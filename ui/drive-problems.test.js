"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const source = fs.readFileSync(path.join(__dirname, "app.js"), "utf8");
const begin = source.indexOf("  // ---- drive problems");
const end = source.indexOf("  async function loadDriveTargets(", begin);
assert(begin >= 0 && end > begin);

function rig({ confirm = true } = {}) {
  const calls = [];
  const element = () => ({ children: [], className: "", textContent: "", type: "", disabled: false, classes: new Set(),
    classList: { toggle(name, on) { on ? this.owner.classes.add(name) : this.owner.classes.delete(name); }, owner: null },
    appendChild(child) { this.children.push(child); }, setAttribute() {}, addEventListener(name, fn) { this[name] = fn; } });
  const make = () => { const e = element(); e.classList.owner = e; return e; };
  const list = make();
  Object.defineProperty(list, "innerHTML", { set() { this.children = []; } });
  const fold = make();
  const ctx = { el: { driveProblems: list, driveProblemsFold: fold }, document: { createElement: make },
    window: { confirm: () => confirm }, setTimeout: () => 0, clearTimeout() {},
    api: async (url, opts) => { calls.push([url, opts && JSON.parse(opts.body)]); if (url === "/api/drive-problems") return { problems: [], operations: [] }; return {}; } };
  vm.createContext(ctx);
  vm.runInContext(source.slice(begin, end) + "\nthis.render = renderDriveProblems; this.run = runProblemAction;", ctx);
  return { ctx, list, fold, calls };
}
const problem = { key: "image:/x/Work.sparseimage", name: "Work", message: "Attached but not mounted.", canRecover: true, canDetach: true };
const labels = (row) => row.children.at(-1).children.map((b) => b.textContent);

test("nothing is shown when no drive has a problem", () => {
  const { ctx, fold } = rig();
  fold.classes.add("hidden");
  ctx.render([], []);
  assert.equal(fold.classes.has("hidden"), true);
});

test("an unmounted image offers Check and Recover, and Detach only when it cannot be recovered", () => {
  const { ctx, list, fold } = rig();
  ctx.render([problem], []);
  assert.equal(fold.classes.has("hidden"), false);
  assert.deepEqual(labels(list.children[0]), ["Check", "Recover"]);
  ctx.render([{ ...problem, canRecover: false }], []);
  assert.deepEqual(labels(list.children[0]), ["Check", "Detach"]);
});

test("Repair appears only after a check found damage, and buttons vanish while a step is running", () => {
  const { ctx, list } = rig();
  ctx.render([problem], [{ key: problem.key, action: "check", state: "damaged", steps: [{ text: "Checking disk6s1", state: "failed" }], message: "Errors found: bad node" }]);
  assert.deepEqual(labels(list.children[0]), ["Check", "Recover", "Repair"]);
  assert.match(list.children[0].children[1].textContent, /✗ Checking disk6s1\nErrors found: bad node/);
  assert.equal(ctx.render([problem], [{ key: problem.key, action: "recover", state: "running", steps: [{ text: "Detaching", state: "running" }], message: "" }]), true);
  assert.equal(list.children[0].children.length, 2, "no buttons while working");
});

test("a recovered drive keeps a confirmation for a minute after it is no longer a problem", () => {
  const { ctx, list } = rig();
  ctx.render([], [{ key: "image:/x", action: "recover", state: "recovered", steps: [], message: "Mounted at /Volumes/Work", finishedAt: Date.now() - 1000 }]);
  assert.equal(list.children.length, 1);
  assert.match(list.children[0].children[1].textContent, /Mounted at \/Volumes\/Work/);
  ctx.render([], [{ key: "image:/x", action: "recover", state: "recovered", steps: [], message: "m", finishedAt: Date.now() - 120000 }]);
  assert.equal(list.children.length, 0);
});

test("repair asks first and sends confirm, a declined repair sends nothing", async () => {
  let t = rig({ confirm: false });
  await t.ctx.run("k", "repair");
  assert.equal(t.calls.length, 0);
  t = rig({ confirm: true });
  await t.ctx.run("k", "repair");
  assert.deepEqual(t.calls[0], ["/api/drive-problems/action", { key: "k", action: "repair", confirm: true }]);
  t = rig();
  await t.ctx.run("k", "recover");
  assert.equal(t.calls[0][1].confirm, false);
});
