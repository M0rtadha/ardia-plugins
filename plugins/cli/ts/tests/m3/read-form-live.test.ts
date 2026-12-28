import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import "../libc-loaded.ts";
import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Browser } from "../../src/browse/cdp/browser.ts";
import type { Page } from "../../src/browse/state/page.ts";
import { State } from "../../src/browse/state/state.ts";

const CHROME = process.env["ARDIA_M3_CHROME"];
const PORT = Number(process.env["ARDIA_M3_PORT_BASE"] ?? "9400") + 23;
const FRAMES: Readonly<Record<string, string>> = { "/note": "<p>Recount due 14 January</p>", "/big": "<p>Big frame text</p>", "/ad": "<p>Buy now</p>", "/pixel": "<p>Pixel</p>" };

let child: ChildProcess | null = null;
let profile = "";
let state: State;
let body = "";
let site: ReturnType<typeof Bun.serve>;

async function answers(): Promise<string | null> {
  try {
    const response = await fetch(`http://127.0.0.1:${PORT}/json/version`);
    return String(((await response.json()) as Record<string, unknown>)["webSocketDebuggerUrl"]);
  } catch {
    return null;
  }
}

async function read(html: string, selector = "main", folded = false): Promise<string[]> {
  body = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Form</title><main>${html}</main></html>`;
  const browser = state.browser as Browser;
  const { targetId } = (await browser.send("Target.createTarget", { url: "about:blank", background: true })) as { targetId: string };
  state.targetInfos.set(targetId, { targetId, type: "page", url: "about:blank", title: "" });
  const page: Page = await state.page(targetId);
  try {
    await page.send("Page.navigate", { url: `http://127.0.0.1:${site.port}/` });
    let ready = false;
    for (let tries = 0; tries < 250 && !ready; tries += 1) {
      await page.refreshFrames();
      ready = page.url.startsWith("http:") && (await page.call("() => document.readyState === 'complete'", [], { frame: page.mainFrame, read: true })) === true;
      if (!ready) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(ready).toBe(true);
    const text = String(await page.call("(s, folded) => { const el = document.querySelector(s); return folded ? ardiaBrowse.readPage(false, el).text : ardiaBrowse.readable(el); }", [selector, folded], { frame: page.mainFrame, read: true }));
    return text.split("\n").filter(Boolean);
  } finally {
    await browser.send("Target.closeTarget", { targetId });
  }
}

describe.skipIf(!CHROME)("read shows what a form holds, against headless Chrome", () => {
  beforeAll(async () => {
    site = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request) => new Response(FRAMES[new URL(request.url).pathname] ?? body, { headers: { "content-type": "text/html; charset=utf-8" } }),
    });
    profile = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-read-form-live-"));
    child = spawn(CHROME as string, ["--headless", "--no-first-run", `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, "about:blank"], { stdio: "ignore" });
    let ws: string | null = null;
    for (let tries = 0; tries < 300 && ws === null; tries += 1) {
      ws = await answers();
      if (ws === null) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (ws === null) throw new Error("headless Chrome didn't answer");
    const endpoint = { ws, source: `--port ${PORT}`, explicit: true, active: null, instance: "live" };
    state = new State({ session: "read-form-live", key: "", browseFd: null, noAutoDialog: false, pinTab: false }, async () => endpoint);
    await state.connect();
  }, 40_000);

  afterAll(async () => {
    await state?.disconnect().catch(() => {});
    child?.kill("SIGKILL");
    void site?.stop(true);
    fs.rmSync(profile, { recursive: true, force: true });
  });

  test("typed values never print: form() and get values show them, masked", async () => {
    expect(
      await read(`<p><label>Card <input autocomplete="cc-number" value="4111111111111111"></label></p><p><label>API key <input readonly value="key-123"></label></p>
        <p><label>Password <input type="password" value="s3cret"></label></p><p>Token <input type="hidden" value="hidden-token"></p><p><input type="submit" value="Send"></p>
        <p><label>Notes <textarea id="notes">first note</textarea></label></p><script>notes.value = "typed later"</script>`),
    ).toEqual(["Card", "API key", "Password", "Token", "Notes", "first note"]);
  });

  test("checkboxes and radios show whether they're on, also when a label draws a hidden one", async () => {
    expect(
      await read(`<style>.gone { display: none }</style><p><label><input type="checkbox" checked> Audited</label></p><p><label><input type="checkbox"> Disputed</label></p>
        <p><input type="checkbox" id="some"> Some</p><p><label><input type="radio" name="r"> Monthly</label> <label><input type="radio" name="r" checked> Yearly</label></p>
        <p><input type="checkbox" id="drawn" class="gone" checked><label for="drawn">Drawn</label></p>
        <label><input type="checkbox" checked><div>In its own block</div></label><p>After</p><script>some.indeterminate = true</script>`),
    ).toEqual(["[x] Audited", "[ ] Disputed", "[-] Some", "[ ] Monthly", "[x] Yearly", "[x] Drawn", "[x] In its own block", "After"]);
  });

  test("ARIA checkboxes and switches show their state once, with their name when they hold no text", async () => {
    expect(
      await read(`<p><button role="switch" aria-checked="true" aria-label="Email alerts"></button></p><p><span role="checkbox" aria-checked="false">Weekly digest</span></p>
        <p><span role="checkbox" aria-checked="mixed">All regions</span></p><p><span role="checkbox" aria-checked="true"><input type="checkbox" checked> Both</span></p>
        <div role="switch" aria-checked="true"><div>Dark mode</div></div><ul role="menu"><li role="menuitemcheckbox" aria-checked="true">Show ruler</li></ul>`),
    ).toEqual(["[x] Email alerts", "[ ] Weekly digest", "[-] All regions", "[x] Both", "[x] Dark mode", "- [x] Show ruler"]);
  });

  test("a hidden input's label shows its state once, whatever hides the input", async () => {
    expect(
      await read(`<label><span hidden><input type="checkbox" checked></span>Hidden parent</label>
        <div role="checkbox" aria-checked="true"><label><input hidden type="checkbox" checked>Wrapped</label></div>
        <details><summary>More</summary><label><input type="checkbox" checked> Folded</label></details>`),
    ).toEqual(["[x] Hidden parent", "[x] Wrapped", "More", "[x] Folded"]);
  });

  test("a control named by a picture keeps that name, and a checked cell keeps its place", async () => {
    expect(
      await read(`<div><button role="switch" aria-checked="true"><img alt="Email alerts"></button></div>
        <table><tr><td>A<td role="checkbox" aria-checked="true">B<tr><td>C<td role="checkbox" aria-checked="false"><td>D<tr role="checkbox" aria-checked="true"><td>E<td>F</table>`),
    ).toEqual(["[x] Email alerts", "A | [x] B", "C | [ ] | D", "[x] E | F"]);
  });

  test("a name on the element around a checkbox doesn't swallow its state", async () => {
    expect(
      await read(`<div><label aria-label="Audited"><input type="checkbox" checked></label></div><div aria-label="Disputed"><input type="checkbox"></div>
        <div aria-label="Weekly"><span role="switch" aria-checked="true"></span></div><p><span aria-label="Icon"></span></p>
        <div aria-label="Monthly"><span hidden role="switch" aria-checked="true"></span></div><ul><li><label><input hidden type="checkbox" checked>Wrapped in its label</label></li></ul>
        <input hidden id="far" type="checkbox" checked><ul><li><label for="far">Labelled from afar</label></li></ul>`),
    ).toEqual(["[x] Audited", "[ ] Disputed [x] Weekly", "[Icon]", "[Monthly]", "- [x] Wrapped in its label", "- [x] Labelled from afar"]);
  });

  test("a named cell keeps its column, with a checkbox in it or not", async () => {
    expect(
      await read(`<table><tr><th>Plan<th>Active<th>Renews<tr><td>Pro<td aria-label="Active"><input type="checkbox" checked><td><input type="checkbox">
        <tr><td>Free<td aria-label="None"><td>No</table>`),
    ).toEqual(["Plan | Active | Renews", "Pro | [x] Active | [ ]", "Free | [None] | No"]);
  });

  test("a switch keeps its own name over its icon's, and its hidden form input adds no second state", async () => {
    const backing = `<input type="checkbox" checked aria-hidden="true" tabindex="-1" style="position:absolute;opacity:0">`;
    expect(
      await read(`<div><span role="switch" aria-checked="true" aria-label="Email alerts"><img alt="On"></span></div>
        <div><button role="switch" aria-checked="true">Alerts</button>${backing}</div><div><label>Digest <button role="switch" aria-checked="true"></button>${backing}</label></div>`),
    ).toEqual(["[x] Email alerts", "[x] Alerts", "Digest [x]"]);
  });

  test("a checkbox's name prints only when the text beside it doesn't say it", async () => {
    expect(
      await read(`<p><input type="checkbox" checked aria-label="Weekly digest"> Weekly digest</p><p><span><input type="checkbox" aria-label="Terms"></span> <b>Terms</b> apply</p>
        <p><input type="checkbox" aria-label="Select all"></p><p><input type="checkbox" aria-label="Pin"> <span hidden>Pin</span></p>
        <p><span role="switch" aria-checked="true" aria-label="News"></span> News</p>`),
    ).toEqual(["[x] Weekly digest", "[ ] Terms apply", "[ ] Select all", "[ ] Pin", "[x] News"]);
    const beside = `<p><span role="switch" aria-checked="true" aria-label="News"></span> News</p><p><i><input type="checkbox" aria-label="Terms"></i> Terms</p>`;
    expect(await read(beside, "[role=switch]")).toEqual(["[x] News"]);
    expect(await read(beside, "i")).toEqual(["[ ] Terms"]);
  });

  test("a label beside its control carries the state, in the control's own cell", async () => {
    expect(
      await read(`<div><span role="checkbox" aria-checked="true"></span><input type="checkbox" checked aria-hidden="true" id="h"><label for="h">Paired one</label></div>
        <div><span role="checkbox" aria-checked="true" aria-label="Nested"><input type="checkbox" checked aria-hidden="true" style="opacity:0" id="n"></span><label for="n">Nested one</label></div><div><input type="checkbox" id="a" checked><label for="a" style="display:inline-block">Checked one</label></div><div><input type="checkbox" id="b"><label for="b" style="display:block">Other one</label></div>
        <div><button role="checkbox" aria-checked="true" id="c"></button><label for="c">Drawn one</label></div><div><label for="d">Switch after</label><button role="switch" aria-checked="false" id="d"></button></div>
        <ul><li><input type="checkbox" id="e" checked><label for="e">In a list</label></ul><p><input type="checkbox" id="f" checked><label for="f" hidden>Unseen</label></p>
        <table><tr><td><input type="checkbox" id="g" checked><td><label for="g">Layla</label></table>`),
    ).toEqual(["[x] Paired one", "[x] Nested one", "[x] Checked one", "[ ] Other one", "[x] Drawn one", "[ ] Switch after", "- [x] In a list", "[x]", "[x] | Layla"]);
  });

  test("a heading shows the state of a control in it", async () => {
    expect(await read(`<h2>Active <input type="checkbox" checked></h2><h2>Plain</h2>`)).toEqual(["## Active [x]", "## Plain"]);
  });

  test("a collapsed filter panel still names its options", async () => {
    const options = Array.from({ length: 18 }, (_, i) => `<div role="checkbox" aria-checked="${i === 1}">Colour ${i}</div>`).join("");
    const lines = await read(`<div>${options}</div><p>${"Long text of the page itself. ".repeat(40)}</p>`, "main", true);
    expect(lines[0]).toStartWith("[filters hidden, 18 options: Colour 0 · Colour 1 · Colour 2");
    expect(lines[0]).toContain("selected: Colour 1");
  });

  test("a checkbox that's a menu button prints nothing, and a switch drawn beside its checkbox prints one state", async () => {
    expect(
      await read(`<p><input type="checkbox" role="button" aria-haspopup="true" aria-label="Main menu"> Menu</p>
        <p><label><input type="checkbox" checked><span role="switch" aria-checked="true"></span> Base only</label></p>
        <table><tr><th>Pick<th>Name<tr><td><input type="checkbox" checked aria-label="Select row 1"><td>Layla</table>`),
    ).toEqual(["Menu", "[x] Base only", "Pick | Name", "[x] Select row 1 | Layla"]);
  });

  test("a select keeps its options and marks the chosen ones", async () => {
    expect(
      await read(`<p><label>Status <select><option>Draft<option selected>Approved<option>Closed</select></label></p>
        <p>Teams <select multiple><option selected>IT<option>HR<option selected>Legal</select></p>`),
    ).toEqual(["Status", "Draft", "Approved (selected)", "Closed", "Teams", "IT (selected)", "HR", "Legal (selected)"]);
    expect(await read(`<select><option label="Shown" value="a" selected></option><option label="Label wins">text</option></select>`)).toEqual(["Shown (selected)", "Label wins"]);
    expect(
      await read(`<select><option selected disabled style="display:none">Choose a plan</option><option hidden>Old plan</option><option>Pro</option></select>
        <select style="display:none"><option selected>Unseen</option></select>`),
    ).toEqual(["Choose a plan (selected)", "Pro"]);
    expect(await read(`Size <select><option selected></option><option>Small</option></select>`)).toEqual(["Size", "Small"]);
  });

  test("table rows and list items show the state of the controls in them", async () => {
    expect(
      await read(`<table><tr><th>User<th>Active<th>Role<tr><td>Layla<td><input type="checkbox" checked><td><select><option>Viewer<option selected>Admin</select>
        <tr><td>Omar<td><input type="checkbox"><td><input value="Editor"></table>
        <ul><li><label><input type="checkbox" checked> Read access</label><li><label><input type="checkbox"> Write access</label><li>Plain <b>item</b><li>Search <input><button>Go</button></ul>`),
    ).toEqual(["User | Active | Role", "Layla | [x] | Viewer Admin (selected)", "Omar | [ ] |", "- [x] Read access", "- [ ] Write access", "- Plain item", "- Search Go"]);
  });

  test("a small frame is read when it's a page of the same site, and an ad, a pixel or an inline frame isn't", async () => {
    expect(
      await read(`<iframe src="/note" width="400" height="60" title="Notes"></iframe><iframe src="/big" width="400" height="200" title="Big"></iframe>
        <iframe src="/ad" width="320" height="50" title="Advertisement"></iframe><iframe src="/pixel" width="1" height="1" title="Tracker"></iframe>
        <iframe srcdoc="<p>Inline</p>" width="320" height="50"></iframe><iframe src="/note" srcdoc="<p>Inline</p>" width="320" height="50"></iframe>
        <iframe src="/note" width="120" height="20" title="Smallest" style="border:0"></iframe><iframe src="/note" width="120" height="19" title="Too low" style="border:0"></iframe>
        <iframe src="http://localhost:${site.port}/note" width="400" height="60" title="Elsewhere"></iframe>`),
    ).toEqual(['[frame "Notes"]', "Recount due 14 January", '[end of frame "Notes"]', '[frame "Big"]', "Big frame text", '[end of frame "Big"]', '[frame "Smallest"]', "Recount due 14 January", '[end of frame "Smallest"]']);
  });
});
