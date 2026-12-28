"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {changedPaths, setStatePath, withTourLock} = require("../lib/tour-state");
const {databaseUtilities, keepCharactersWhole} = require("../lib/whole-characters");

function fakeDatabase(data = {}) {
  const read = path => path.split("/").reduce((node, key) => node?.[key], data) ?? null;
  const updates = [];
  return {
    data, updates,
    ref: path => ({
      get: async () => ({val: () => structuredClone(read(path))}),
      async transaction(change) {
        const next = change(structuredClone(read(path)));
        if (next === undefined) return {committed: false};
        setStatePath(data, path, next);
        return {committed: true};
      },
      async update(values) {
        updates.push(values);
        for (const [key, value] of Object.entries(values)) setStatePath(data, key, structuredClone(value));
      },
    }),
  };
}

test("only changed fields are written, including removals and array items", () => {
  assert.deepEqual(changedPaths(
    {tour: {name: "A", sponsors: [{id: 1, paid: false}], old: {x: 1}}},
    {tour: {name: "A", sponsors: [{id: 1, paid: true}], empty: null}, job: {to: "x"}},
  ), {"tour/sponsors/0/paid": true, "tour/old": null, "job": {to: "x"}});
});

test("a change commits once, touches only its own fields and releases the lock", async () => {
  const db = fakeDatabase({tours: {a: {version: 1, name: "A"}, b: {version: 7}}});
  await withTourLock(db, "a", lock => lock.change(["tours/a"], state => { state.tours.a.version = 2; }));
  assert.deepEqual(db.updates, [{"tours/a/version": 2}]);
  assert.deepEqual(db.data, {tours: {a: {version: 2, name: "A"}, b: {version: 7}}, mrt_tour_locks: {}});
});

test("a rejected change writes nothing and releases the lock", async () => {
  const db = fakeDatabase({tours: {a: {version: 1}}});
  await assert.rejects(withTourLock(db, "a", lock => lock.change(["tours/a"], state => {
    state.tours.a.version = 2; throw new Error("no");
  })), /no/);
  assert.deepEqual(db.updates, []);
  assert.deepEqual(db.data.mrt_tour_locks, {});
});

test("writers of one tour take turns; another tour does not wait", async () => {
  const db = fakeDatabase({tours: {a: {count: 0}}});
  const add = () => withTourLock(db, "a", lock => lock.change(["tours/a"], state => { state.tours.a.count += 1; }));
  await Promise.all([add(), add(), add()]);
  assert.equal(db.data.tours.a.count, 3);
  await withTourLock(db, "a", () => withTourLock(db, "b", async () => {}, {waitMs: 0}));
});

test("a busy lock gives up; an expired one is taken over and its old holder cannot write", async () => {
  const db = fakeDatabase({mrt_tour_locks: {a: {owner: "other", expiresAt: Date.now() + 60000}}});
  await assert.rejects(withTourLock(db, "a", async () => {}, {waitMs: 0}), /being updated/);
  assert.equal(db.data.mrt_tour_locks.a.owner, "other");
  db.data.mrt_tour_locks.a.expiresAt = Date.now() - 1;
  await assert.rejects(withTourLock(db, "a", async lock => {
    db.data.mrt_tour_locks.a = {owner: "next", expiresAt: Date.now() + 60000};
    await lock.commit({x: 1});
  }), /Data changed/);
  assert.deepEqual(db.updates, []);
  assert.equal(db.data.mrt_tour_locks.a.owner, "next");
});

test("a message has no character that a cut can damage, and decodes to the same text", () => {
  const utilities = {stringify: JSON.stringify};
  keepCharactersWhole(utilities);
  const data = {name: "Caf\u00e9 \u{1F3DC}\uFE0F \"quoted\"", key: undefined};
  const message = utilities.stringify(data);
  assert.doesNotMatch(message, /[\ud800-\udfff]/);
  assert.deepEqual(JSON.parse(message), {name: data.name});
  assert.equal(utilities.stringify(undefined), undefined);
});

test("the Admin SDK's own copy has the emoji fix", () => {
  require("../index");
  assert.equal(databaseUtilities().stringify.keepsCharactersWhole, true);
});
