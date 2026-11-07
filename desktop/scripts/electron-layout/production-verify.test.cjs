const test = require("node:test");
const assert = require("node:assert/strict");
const { assertProductionGeometry, assertProductionMenu, assertNetworkSearchGeometry } = require("./production-verify.cjs");

const rect = { left: 180, top: 100, right: 500, bottom: 400, width: 320, height: 300 };
const geometry = {
  entryPath: "/dist/index.html", fixturePreload: true, shellPresent: true,
  taskListPresent: true, inspectorPresent: true, galleryPresent: false,
  viewport: { width: 760, height: 560, clientWidth: 760, scrollWidth: 760 },
  regions: Array.from({ length: 4 }, () => ({ ...rect })),
  rows: Array.from({ length: 6 }, () => ({ ...rect })),
  rowIds: Array.from({ length: 6 }, (_, i) => `task-${i}`),
  scrolling: { list: "auto", inspector: "auto" },
};
test("accepts complete isolated Current workbench geometry", () => {
  assert.doesNotThrow(() => assertProductionGeometry(geometry, 760, 560));
});
for (const [name, change] of [
  ["wrong entry", { entryPath: "/dist/design-system.html" }],
  ["missing fixture", { fixturePreload: false }],
  ["missing shell", { shellPresent: false }],
  ["missing task list", { taskListPresent: false }],
  ["missing inspector", { inspectorPresent: false }],
  ["gallery instead of production", { galleryPresent: true }],
  ["wrong viewport", { viewport: { ...geometry.viewport, width: 1120 } }],
  ["horizontal overflow", { viewport: { ...geometry.viewport, scrollWidth: 761 } }],
  ["missing task", { rows: geometry.rows.slice(1) }],
  ["duplicate task", { rowIds: Array(6).fill("same") }],
  ["missing region", { regions: geometry.regions.slice(1) }],
  ["clipped region", { regions: [{ ...rect, bottom: 600 }, ...geometry.regions.slice(1)] }],
  ["zero-size row", { rows: [{ ...rect, width: 0 }, ...geometry.rows.slice(1)] }],
  ["lost independent scroll", { scrolling: { list: "visible", inspector: "auto" } }],
]) test(`rejects ${name}`, () => assert.throws(() => assertProductionGeometry({ ...geometry, ...change }, 760, 560)));

const menu = {
  trigger: { left: 400, right: 438, top: 100, bottom: 138 },
  menu: { parentIsBody: true, position: "fixed", visibility: "visible", placement: "bottom", left: 240, right: 438, top: 146, bottom: 400 },
};
test("accepts visible non-overlapping Portal menu", () => assert.doesNotThrow(() => assertProductionMenu(menu, "bottom")));
for (const [name, change] of [
  ["not a portal", { parentIsBody: false }], ["not fixed", { position: "absolute" }],
  ["hidden", { visibility: "hidden" }], ["wrong placement", { placement: "top" }],
  ["outside viewport", { right: 761 }], ["overlapping trigger", { top: 120 }],
]) test(`rejects menu ${name}`, () => assert.throws(() => assertProductionMenu({ ...menu, menu: { ...menu.menu, ...change } }, "bottom")));

const search = {
  viewport: { width: 760, height: 560, clientWidth: 760, scrollWidth: 760 },
  main: { top: 74, overflowY: "auto" },
  controlRects: [{ left: 182, right: 732, top: 143, bottom: 183 }],
  rowRects: Array.from({ length: 12 }, (_, i) => ({ left: 182 + (i % 2) * 284, top: 220 + Math.floor(i / 2) * 240 })),
  nestedOverflowY: { workspace: "visible", body: "visible", list: "visible" },
};
test("accepts responsive cards with one scrolling owner", () => assert.doesNotThrow(() => assertNetworkSearchGeometry(search, 2)));
for (const [name, change] of [
  ["lost results", { rowRects: search.rowRects.slice(1) }],
  ["hidden controls", { controlRects: [{ ...search.controlRects[0], bottom: 561 }] }],
  ["page overflow", { viewport: { ...search.viewport, scrollWidth: 800 } }],
  ["wrong scroll owner", { main: { ...search.main, overflowY: "visible" } }],
  ["nested scrolling", { nestedOverflowY: { ...search.nestedOverflowY, list: "auto" } }],
]) test(`rejects search ${name}`, () => assert.throws(() => assertNetworkSearchGeometry({ ...search, ...change }, 2)));
test("rejects wrong responsive column count", () => assert.throws(() => assertNetworkSearchGeometry(search, 3)));
