import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("UI verification selects the visible composer when cached editors remain in the document", () => {
  const source = readFileSync(new URL("../../scripts/test-anticodex-ui-chat-smoke.mjs", import.meta.url), "utf8");
  const declaration = source.match(/const VISIBLE_COMPOSER_EXPRESSION = (".*");/);
  assert.ok(declaration, "composer operations must share a visible-editor selection");
  const select = new Function("document", "return " + JSON.parse(declaration[1]));
  const hidden = { checkVisibility: () => false };
  const visible = { checkVisibility: () => true };
  const marked = { checkVisibility: () => true };
  const document = (preferred, all) => ({
    querySelectorAll: (selector) => selector.startsWith("[data-codex-composer]") ? preferred : all,
  });

  assert.equal(select(document([hidden], [hidden, visible])), visible);
  assert.equal(select(document([hidden, marked], [visible, hidden, marked])), marked);
  assert.equal(select(document([], [])), undefined);
});
