"use strict";
/* The Realtime Database SDK cuts a long message into 16,384-unit frames without looking at what
   it cuts. An emoji is two units, so one that straddles a cut is sent as two halves, each of
   which becomes U+FFFD: the saved text is damaged for good. That destroyed a tour's emoji on
   2026-12-22, and @firebase/database 1.1.8 (the newest release then) still does it.

   The SDK builds every message with stringify() from @firebase/util. Writing those characters as
   JSON escapes there makes the message plain ASCII at every possible cut, and the server decodes
   the same text. If an SDK update stops using that function, scripts/workflow-suite.mjs fails on
   its long emoji text. */
const {createRequire} = require("node:module");

const escapeSurrogates = (json) =>
  json.replace(/[\ud800-\udfff]/g, (unit) => `\\u${unit.charCodeAt(0).toString(16)}`);

/* The copy of @firebase/util the Admin SDK itself loads, whatever npm's folder layout. */
function databaseUtilities() {
  const admin = createRequire(require.resolve("firebase-admin/database"));
  return createRequire(admin.resolve("@firebase/database-compat/standalone"))("@firebase/util");
}

function keepCharactersWhole(utilities = databaseUtilities()) {
  const original = utilities.stringify;
  if (original.keepsCharactersWhole) return;
  utilities.stringify = (data) => {
    const json = original(data);
    return typeof json === "string" ? escapeSurrogates(json) : json;
  };
  utilities.stringify.keepsCharactersWhole = true;
}

module.exports = {databaseUtilities, keepCharactersWhole};
