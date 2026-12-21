// The trusted-page check across windows: each window loads the page with its own query.
const test = require("node:test");
const assert = require("node:assert/strict");
const { pathToFileURL } = require("node:url");
const { trustedUrl, isTrustedSender } = require("../electron/trust.cjs");
const index = "/Applications/Forge AI.app/Contents/Resources/app.asar/dist/index.html";
const href = pathToFileURL(index).href;

test("the app page is trusted in every window, with the window's own query and no other", () => {
  assert.ok(trustedUrl(href, index));
  assert.ok(trustedUrl(href + "?window=2&fresh=1", index));
  assert.equal(trustedUrl(href + "?window=2&x=1", index), false, "any other query is refused");
  assert.equal(trustedUrl(href + "#code", index), false, "a fragment is refused");
});

test("another file, a web page or a frame is not", () => {
  assert.equal(trustedUrl(pathToFileURL("/tmp/index.html").href + "?window=1", index), false);
  assert.equal(trustedUrl("https://example.com/?x=" + encodeURIComponent(href), index), false);
  assert.equal(isTrustedSender({ senderFrame: { parent: {}, url: href } }, index), false);
  assert.ok(isTrustedSender({ senderFrame: { parent: null, url: href + "?window=3&fresh=0" } }, index));
});
