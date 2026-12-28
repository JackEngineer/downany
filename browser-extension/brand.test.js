const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const load = (name) => fs.readFileSync(path.join(__dirname, name));
const manifest = JSON.parse(load("manifest.json"));

test("uses the desktop mark and exact shared theme tokens in both views", () => {
  assert.deepEqual(load("icons/current-mark.webp"), load("../assets/brand/current-mark.webp"));
  assert.deepEqual(load("brand-tokens.css"), load("../design-system/tokens.css"));
  for (const view of ["popup", "install"]) {
    const html = load(view + ".html").toString();
    assert.match(html, /src="icons\/current-mark\.webp"/);
    assert.ok(html.indexOf('href="brand-tokens.css"') >= 0);
    assert.ok(html.indexOf('href="brand-tokens.css"') < html.indexOf('href="' + view + '.css"'));
  }
});

test("Chrome manifest icons match their declared PNG dimensions", () => {
  for (const icons of [manifest.icons, manifest.action.default_icon]) {
    for (const [size, location] of Object.entries(icons)) {
      const png = load(location);
      assert.equal(png.subarray(1, 4).toString(), "PNG");
      assert.equal(png.readUInt32BE(16), Number(size));
      assert.equal(png.readUInt32BE(20), Number(size));
    }
  }
});
