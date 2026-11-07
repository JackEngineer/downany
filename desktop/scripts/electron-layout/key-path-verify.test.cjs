const test = require("node:test");
const assert = require("node:assert/strict");
const { assertActionable, inspectAction } = require("./key-path-verify.cjs");

const valid = {
  name: "Export diagnostics", enabled: true, hit: true,
  overflowingContainers: [],
  rect: { left: 20, top: 40, right: 200, bottom: 70, width: 180, height: 30 },
  viewport: { width: 524, height: 441, clientWidth: 524, scrollWidth: 524 },
};
test("accepts an enabled, visible, hittable key action", () => {
  assert.doesNotThrow(() => assertActionable(valid));
});
for (const [name, change] of [
  ["disabled", { enabled: false }],
  ["covered", { hit: false }],
  ["clipped", { rect: { ...valid.rect, right: 525 } }],
  ["no size", { rect: { ...valid.rect, width: 0 } }],
  ["undersized", { rect: { ...valid.rect, height: 19 } }],
  ["above viewport", { rect: { ...valid.rect, top: -1 } }],
  ["below viewport", { rect: { ...valid.rect, bottom: 442 } }],
  ["left clipped", { rect: { ...valid.rect, left: -1 } }],
  ["horizontal overflow", { viewport: { ...valid.viewport, scrollWidth: 600 } }],
  ["inner horizontal overflow", { overflowingContainers: ["settings-tabs"] }],
]) {
  test(`rejects a ${name} key action`, () => assert.throws(() => assertActionable({ ...valid, ...change })));
}

test("inspectAction retains Current container checks and optional click", async () => {
  let inspected = "";
  const win = { webContents: { executeJavaScript: async (script, userGesture) => {
    inspected = script;
    assert.equal(userGesture, true);
    return valid;
  } } };
  assert.deepEqual(await inspectAction(win, ".wb-new-download", "New download", true), valid);
  assert.match(inspected, /document\.elementFromPoint/);
  assert.match(inspected, /scrollIntoView/);
  assert.match(inspected, /aria-disabled/);
  for (const selector of [".current-toolbar", ".current-task-table", ".current-inspector", ".new-download-dialog", ".wb-full-view", ".settings-tabs"]) {
    assert.ok(inspected.includes(selector), `Missing overflow container: ${selector}`);
  }
  assert.match(inspected, /if \(true\) target\.click\(\)/);
});

test("inspectAction propagates a blocked hit instead of accepting it", async () => {
  const win = { webContents: { executeJavaScript: async () => ({ ...valid, hit: false }) } };
  await assert.rejects(inspectAction(win, ".wb-new-download", "New download"));
});
