import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SqliteStore } from "../../dist/memory/sqlite-store.js";

function openFresh(prefix) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  return { dir, dbPath: path.join(dir, "memory.sqlite") };
}

test("transaction: immediate mode takes the write lock at BEGIN; the default stays deferred", () => {
  const { dir, dbPath } = openFresh("pir-txn-");
  const store = SqliteStore.open(dbPath);
  store.run("CREATE TABLE atomic_probe (v INTEGER)");
  try {
    // Default (deferred): a transaction that has only read does not block a
    // second connection's write in WAL mode.
    store.transaction(() => {
      store.get("SELECT COUNT(*) AS n FROM atomic_probe");
      const other = new DatabaseSync(dbPath);
      other.exec("PRAGMA busy_timeout = 0");
      try {
        other.exec("INSERT INTO atomic_probe (v) VALUES (1)");
      } finally {
        other.close();
      }
    });
    assert.equal(store.get("SELECT COUNT(*) AS n FROM atomic_probe").n, 1);

    // Immediate: the write lock is held from BEGIN, so another connection
    // cannot write even though this transaction has not written yet. That is
    // what makes a read-then-write sequence (COUNT(*) + 1, then INSERT) race
    // free.
    store.transaction(
      () => {
        const other = new DatabaseSync(dbPath);
        other.exec("PRAGMA busy_timeout = 0");
        try {
          assert.throws(
            () => other.exec("INSERT INTO atomic_probe (v) VALUES (2)"),
            /database is locked|SQLITE_BUSY/i,
          );
        } finally {
          other.close();
        }
      },
      { immediate: true },
    );
    assert.equal(store.get("SELECT COUNT(*) AS n FROM atomic_probe").n, 1);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("transaction: immediate mode commits and rolls back like the default", () => {
  const { dir, dbPath } = openFresh("pir-txn-rollback-");
  const store = SqliteStore.open(dbPath);
  store.run("CREATE TABLE atomic_probe (v INTEGER)");
  try {
    const value = store.transaction(
      () => {
        store.run("INSERT INTO atomic_probe (v) VALUES (?)", 7);
        return store.get("SELECT v FROM atomic_probe").v;
      },
      { immediate: true },
    );
    assert.equal(value, 7);

    assert.throws(
      () =>
        store.transaction(
          () => {
            store.run("INSERT INTO atomic_probe (v) VALUES (?)", 8);
            throw new Error("boom");
          },
          { immediate: true },
        ),
      /boom/,
    );
    assert.deepEqual(
      store.all("SELECT v FROM atomic_probe ORDER BY v").map((row) => row.v),
      [7],
    );
    // The failed transaction released the write lock: a later immediate
    // transaction still succeeds.
    store.transaction(() => store.run("INSERT INTO atomic_probe (v) VALUES (?)", 9), { immediate: true });
    assert.equal(store.get("SELECT COUNT(*) AS n FROM atomic_probe").n, 2);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("transaction: a nested call joins the open transaction — one commit, no second BEGIN", () => {
  const { dir, dbPath } = openFresh("pir-txn-join-");
  const store = SqliteStore.open(dbPath);
  store.run("CREATE TABLE atomic_probe (v INTEGER)");
  try {
    const result = store.transaction(() => {
      store.run("INSERT INTO atomic_probe (v) VALUES (1)");
      // A store method that opens its own immediate transaction (finding
      // insert) inside a unit that already holds the write lock.
      const inner = store.transaction(() => {
        store.run("INSERT INTO atomic_probe (v) VALUES (2)");
        const innermost = store.transaction(() => store.run("INSERT INTO atomic_probe (v) VALUES (3)"));
        return `inner+${innermost === undefined ? "ok" : innermost}`;
      }, { immediate: true });
      return `outer+${inner}`;
    }, { immediate: true });
    assert.equal(result, "outer+inner+ok");
    assert.deepEqual(
      store.all("SELECT v FROM atomic_probe ORDER BY v").map((row) => row.v),
      [1, 2, 3],
    );
    // The joined calls left nothing open: the next transaction starts clean.
    store.transaction(() => store.run("INSERT INTO atomic_probe (v) VALUES (4)"));
    assert.equal(store.get("SELECT COUNT(*) AS n FROM atomic_probe").n, 4);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("transaction: a joined failure rolls the whole unit back, even when the outer body caught it", () => {
  const { dir, dbPath } = openFresh("pir-txn-join-fail-");
  const store = SqliteStore.open(dbPath);
  store.run("CREATE TABLE atomic_probe (v INTEGER)");
  const values = () => store.all("SELECT v FROM atomic_probe ORDER BY v").map((row) => row.v);
  try {
    // SQLite has no partial rollback here: the outer transaction cannot keep
    // its own writes once a joined one failed, so the joined error comes out
    // of the outermost call and nothing is committed.
    assert.throws(
      () =>
        store.transaction(() => {
          store.run("INSERT INTO atomic_probe (v) VALUES (1)");
          try {
            store.transaction(() => {
              store.run("INSERT INTO atomic_probe (v) VALUES (2)");
              throw new Error("joined boom");
            }, { immediate: true });
          } catch {
            // The outer body believes it handled the failure.
          }
          store.run("INSERT INTO atomic_probe (v) VALUES (3)");
          return "handled";
        }, { immediate: true }),
      /joined boom/,
    );
    assert.deepEqual(values(), []);
    // The failure left no open transaction behind.
    store.transaction(() => store.run("INSERT INTO atomic_probe (v) VALUES (9)"));
    assert.deepEqual(values(), [9]);

    // Uncaught, it is the same rollback with the same error.
    assert.throws(
      () =>
        store.transaction(() => {
          store.run("INSERT INTO atomic_probe (v) VALUES (8)");
          store.transaction(() => {
            store.run("INSERT INTO atomic_probe (v) VALUES (7)");
            throw new Error("joined again");
          });
        }),
      /joined again/,
    );
    assert.deepEqual(values(), [9]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("transaction: a joined request for the write lock under a deferred outer transaction is refused", () => {
  const { dir, dbPath } = openFresh("pir-txn-join-lock-");
  const store = SqliteStore.open(dbPath);
  store.run("CREATE TABLE atomic_probe (v INTEGER)");
  const values = () => store.all("SELECT v FROM atomic_probe ORDER BY v").map((row) => row.v);
  try {
    // The guarantee an immediate transaction asks for — the write lock from
    // BEGIN on — cannot be given to a call that joins a deferred one.
    assert.throws(
      () =>
        store.transaction(() => {
          store.run("INSERT INTO atomic_probe (v) VALUES (1)");
          store.transaction(() => store.run("INSERT INTO atomic_probe (v) VALUES (2)"), { immediate: true });
        }),
      /asked for the write lock at BEGIN.*deferred/s,
    );
    assert.deepEqual(values(), [], "the outer transaction rolled back with the refusal");
    store.transaction(() => store.run("INSERT INTO atomic_probe (v) VALUES (3)"));
    assert.deepEqual(values(), [3], "the store is usable again");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
