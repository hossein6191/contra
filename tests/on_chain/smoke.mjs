/* Contra against GenLayer Studio (chain 61999, Studio v0.123, GenVM v0.4), with throwaway accounts.
 *
 *   npm ci                                     # genlayer-js 2.0.0 and viem 2.56.8, pinned
 *   node tests/on_chain/smoke.mjs              # the whole run, about forty minutes
 *   RESUME=1 node tests/on_chain/smoke.mjs     # continue a run that was cut off
 *
 * Every deploy and write carries the fees quoted by estimateTransactionFees and is checked for FINALIZED and its
 * execution result. Three generated accounts play the story; no key is printed:
 *   LANDLORD  drafts three lease clauses, each holding 0.2 GEN (bonds of 0.02 GEN)
 *   TENANT    the other party to each
 *   STRANGER  no party; tries to dispute, then decides an unanswered dispute by default
 *
 *   T1  "the deposit will be returned after the final inspection": TENANT reads it as unconditional, LANDLORD as
 *       conditional on no damage. Written to bear both: contra proferentem, the sum to TENANT.
 *   T2  "one month's notice": TENANT claims a double-deposit penalty the words cannot bear; LANDLORD's plain
 *       reading wins; TENANT settles at once, waiving.
 *   T3  TENANT disputes and LANDLORD never answers: after the response window STRANGER calls default.
 * The real model reads the clauses, so the script prints what it decided and checks the money against the
 * receipts: each account moved exactly what the rulings decided, less only its own fees.
 */
import { createClient, createAccount } from "genlayer-js";
import { studionet } from "genlayer-js/chains";
import { generatePrivateKey } from "viem/accounts";
import { getAddress } from "viem";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const RPC = "https://studio.genlayer.com/api";
const EXPLORER = "https://explorer-studio.genlayer.com";
const STATE = process.env.STATE || join(tmpdir(), "contra-smoke-state.json");
const RECORD = process.env.RECORD || STATE.replace(/\.json$/, "") + "-record.json";
const FILE = new URL("../../contracts/contra.py", import.meta.url);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toISOString().slice(11, 19);
const rpc = async (m, p) => {
  let last;
  for (let i = 0; i < 90; i++) {
    try {
      const r = await fetch(RPC, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: m, params: p }) });
      const j = await r.json();
      if (j.error && (j.error.code === -32029 || j.error.code === -32429 || r.status === 429)) { await sleep(((j.error.data?.retry_after_seconds) || 20) * 1000); continue; }
      if (j.error) { last = new Error(m + ": " + JSON.stringify(j.error).slice(0, 200)); await sleep(6000); continue; }
      return j.result;
    } catch (e) { last = e; await sleep(4000); }
  }
  throw last;
};
let pass = 0, fail = 0;
const ok = (n, c, d = "") => { c ? pass++ : fail++; console.log(`${c ? "PASS" : "FAIL"}  ${n}${d ? "  - " + d : ""}`); return !!c; };
const GEN = 10n ** 18n;
const gen = (v) => (Number(v) / 1e18).toString();
const tally = (v) => `${v.agree} agree, ${v.disagree} disagree, ${v.idle} idle`;
const sha = (b) => createHash("sha256").update(b).digest("hex");
const big = (k, v) => (typeof v === "bigint" ? v.toString() : v);
// ---------- state ----------
const st = existsSync(STATE) && process.env.RESUME ? JSON.parse(readFileSync(STATE, "utf8")) : {};
st.keys = st.keys || {}; st.steps = st.steps || {}; st.views = st.views || {}; st.order = st.order || []; st.ids = st.ids || {};
const SOURCE_SHA = sha(readFileSync(FILE));
if (st.source_sha256 && st.source_sha256 !== SOURCE_SHA) { console.log(`the state file ${STATE} belongs to a run of another contract file; start without RESUME, or name another STATE`); process.exit(2); }
const save = () => {
  writeFileSync(STATE, JSON.stringify(st, big, 1));
  const { keys, ...shown } = st;       // the record carries no key
  writeFileSync(RECORD, JSON.stringify(shown, big, 1));
};
st.source_sha256 = SOURCE_SHA;
const ROLES = {
  landlord: "LANDLORD, who drafts every clause",
  tenant: "TENANT, the other party to each clause",
  stranger: "STRANGER, who is party to nothing",
};
for (const k of Object.keys(ROLES)) st.keys[k] = st.keys[k] || generatePrivateKey();
const acct = {}, client = {};
for (const k of Object.keys(ROLES)) { acct[k] = createAccount(st.keys[k]); client[k] = createClient({ chain: studionet, account: acct[k] }); }
const rd = createClient({ chain: studionet });
st.accounts = Object.fromEntries(Object.keys(ROLES).map((k) => [k, getAddress(acct[k].address)]));
save();

const need = (value, what) => {
  if (value === undefined || value === null || value === "") {
    ok(`the receipt carries ${what}`, false, "stopping: nothing after this step can be sent without it");
    st.checks = { pass, fail }; save();
    process.exit(1);
  }
  return value;
};

const balance = async (a) => BigInt(await rpc("eth_getBalance", [a, "latest"]) || "0x0");
const nonceOf = async (a) => Number(BigInt(await rpc("eth_getTransactionCount", [a, "latest"]) || "0x0"));
const fundOnce = async (k, whole) => {
  st.funded = st.funded || {};
  if (st.funded[k]) return;
  await rpc("sim_fundAccount", { account_address: getAddress(acct[k].address), amount: whole * 1e18 });
  for (let i = 0; i < 20 && (await balance(acct[k].address)) === 0n; i++) await sleep(3000);
  st.funded[k] = String(await balance(acct[k].address)); save();
};

// ---------- fees: quoted by the network for every transaction ----------
const feesFor = async (who) => {
  const q = await client[who].estimateTransactionFees();
  if (!q?.distribution || q.feeValue === undefined) throw new Error("the network gave no fee quote");
  return { distribution: q.distribution, ...(q.messageAllocations ? { messageAllocations: q.messageAllocations } : {}), feeValue: q.feeValue };
};

// ---------- transactions ----------
const errText = (e) => String(e?.details || e?.shortMessage || e?.cause?.message || e?.message || e);
const sendRaw = async (who, what, make) => {
  const addr = acct[who].address;
  for (let i = 0; ; i++) {
    const n0 = await nonceOf(addr);
    try { return await make(); } catch (e) {
      const text = errText(e);
      if (i >= 8) throw e;
      console.log(`      ${what} was not taken (${text.slice(0, 90)}); looking again in 20s`);
      await sleep(20000);
      if ((await nonceOf(addr)) > n0) {
        const list = await rpc("sim_getTransactionsForAddress", [addr]);
        const hit = (list || []).find((t) => String(t.from_address).toLowerCase() === addr.toLowerCase() && Number(t.nonce) === n0);
        if (hit?.hash) return hit.hash;
        throw new Error(what + " landed but its hash could not be read back");
      }
    }
  }
};
const countVotes = (t) => { let a = 0, d = 0, idl = 0; for (const k in (t.consensus_data?.votes || {})) { const v = t.consensus_data.votes[k]; if (v === "agree") a++; else if (v === "disagree") d++; else idl++; } return { agree: a, disagree: d, idle: idl }; };
const wait = async (tx) => {
  let stuck = 0;
  for (let i = 0; i < 900; i++) {
    await sleep(4000);
    const t = await rpc("eth_getTransactionByHash", [tx]);
    if (t?.status === "FINALIZED") {
      const lr = t.consensus_data?.leader_receipt, one = Array.isArray(lr) ? lr[0] : lr;
      let msg = "";
      try { msg = Buffer.from(one.result, "base64").toString("utf8").replace(/[^\x20-\x7e]/g, " ").trim(); } catch (e) {}
      const v = countVotes(t);
      return { tx, status: t.status, result: t.result_name || "", exec: t.txExecutionResultName || "", msg, votes: v, applied: v.agree * 2 > v.agree + v.disagree + v.idle, address: t.data?.contract_address || t.to_address || "", fee_deposit: String(t.fees?.deposit || "0") };
    }
    if (t?.status === "UNDETERMINED" && (stuck = stuck + 1) > 150) return { tx, status: "UNDETERMINED", result: t.result_name || "", exec: "", msg: "UNDETERMINED", votes: countVotes(t), applied: false, address: "", fee_deposit: "0" };
    if (t?.status === "CANCELED") return { tx, status: "CANCELED", result: "", exec: "", msg: "CANCELED", votes: { agree: 0, disagree: 0, idle: 0 }, applied: false, address: "", fee_deposit: "0" };
    if (i > 0 && i % 75 === 0) console.log(`      [${stamp()}] still ${t?.status || "unknown"} after ${Math.round(i * 4 / 60)} minutes: ${tx}`);
  }
  return { tx, status: "TIMEOUT", result: "", exec: "", msg: "TIMEOUT", votes: { agree: 0, disagree: 0, idle: 0 }, applied: false, address: "", fee_deposit: "0" };
};
const jsonOf = (msg) => { const b = String(msg).indexOf("{"); if (b === -1) return null; try { return JSON.parse(String(msg).slice(b)); } catch (e) { return null; } };

// What a step moved for its sender, fees aside, read off its own receipt: value it kept, value it returned, value
// a withdrawal paid out. Every payout of this contract goes to credit, so nobody but the sender moves in a step.
const contractDelta = (fn, value, j, exec) => {
  if (exec !== "FINISHED_WITH_RETURN") return 0n;   // a raised call takes nothing
  if (fn === "withdraw") return BigInt(j?.withdrawn || 0);
  if (j && j.ok === false) return -value + BigInt(j.returned || 0);
  return -value;
};

// One step: a signed transaction with fees, its status and execution result, its tally, what it returned, and the
// sender's balance before and after. The fee is what the balance moved beyond the receipt's own movement; it must
// be at least zero and at most the deposit the transaction carried. A balance that does not fit is read once more
// a few seconds later before it is failed: an emitted transfer can land a moment after the receipt.
const call = async (id, who, fn, args = [], opt = {}) => {
  const value = opt.value || 0n;
  if (!st.steps[id]) { st.steps[id] = { id, who, fn, args: args.map(String), value: String(value), tries: [] }; st.order.push(id); }
  const rec = st.steps[id];
  if (!rec.done) {
    let r;
    for (;;) {
      if (!rec.pending) {
        rec.before = String(await balance(acct[who].address));
        const fees = await feesFor(who);
        rec.fee_quote = String(fees.feeValue);
        rec.pending = await sendRaw(who, fn, () => client[who].writeContract({ address: st.contract, functionName: fn, args, ...(value ? { value } : {}), fees }));
        save();
      }
      r = await wait(rec.pending);
      const j = jsonOf(r.msg);
      const want = contractDelta(fn, value, j, r.exec);
      let after = await balance(acct[who].address);
      let charged = want - (after - BigInt(rec.before));
      // an emitted transfer can land some seconds after the receipt: read again until the balance fits
      for (let k = 0; k < 8 && (charged < 0n || charged > BigInt(rec.fee_quote)); k++) { await sleep(8000); after = await balance(acct[who].address); charged = want - (after - BigInt(rec.before)); }
      rec.tries.push({ tx: r.tx, status: r.status, result: r.result, exec: r.exec, votes: r.votes, applied: r.applied, msg: r.msg, moved: String(want), fee: String(charged), fee_quote: rec.fee_quote, at: stamp() });
      rec.pending = null; save();
      console.log(`      [${stamp()}] ${who.toUpperCase()} ${fn}(${args.map((x) => String(x).slice(-32)).join(", ")})${value ? " +" + gen(value) + " GEN" : ""}  ${r.tx}  ${r.status} ${r.exec}  ${tally(r.votes)}  fee ${gen(charged)}`);
      if (r.msg === "TIMEOUT" || rec.tries.length >= 4) break;
      if (!r.applied && ["answer", "appeal"].includes(fn)) { console.log("      the validators did not carry that round (" + tally(r.votes) + "), so nothing was stored; sending it again"); continue; }
      break;
    }
    rec.done = true; save();
  }
  const last = rec.tries[rec.tries.length - 1];
  return { ...last, j: jsonOf(last.msg), tries: rec.tries };
};
const done = (r) => r.status === "FINALIZED" && r.exec === "FINISHED_WITH_RETURN";
const feeOk = (r) => BigInt(r.fee) >= 0n && BigInt(r.fee) <= BigInt(r.fee_quote);
const refused = (r, words) => r.status === "FINALIZED" && r.exec === "FINISHED_WITH_ERROR" && r.msg.includes(words) && feeOk(r);
const votes = (r) => r.tries.map((t) => tally(t.votes)).join(", then ");

const deploy = async (id, who) => {
  if (!st.steps[id]) { st.steps[id] = { id, who, fn: "deploy contra.py", args: [], value: "0", tries: [] }; st.order.push(id); }
  const rec = st.steps[id];
  if (!rec.done) {
    const code = readFileSync(FILE, "utf8");
    for (;;) {
      if (!rec.pending) {
        rec.before = String(await balance(acct[who].address));
        const fees = await feesFor(who);
        rec.fee_quote = String(fees.feeValue);
        rec.pending = await sendRaw(who, "deploy", () => client[who].deployContract({ code, args: [], leaderOnly: false, fees }));
        save();
      }
      const r = await wait(rec.pending);
      const charged = BigInt(rec.before) - (await balance(acct[who].address));
      rec.tries.push({ tx: r.tx, status: r.status, result: r.result, exec: r.exec, votes: r.votes, applied: r.applied, msg: r.msg.slice(0, 300), moved: "0", fee: String(charged), fee_quote: rec.fee_quote, at: stamp() });
      rec.address = r.address; rec.pending = null; save();
      console.log(`      [${stamp()}] ${who.toUpperCase()} deploy contra.py  ${r.tx}  ${r.status} ${r.exec}  ${tally(r.votes)}  ${r.address}`);
      if (r.applied || r.msg === "TIMEOUT" || rec.tries.length >= 3) break;
    }
    rec.done = true; save();
  }
  return { address: rec.address, ...rec.tries[rec.tries.length - 1] };
};

// ---------- reads: paced, and made again on a 429 or on "Contract not found" ----------
let lastRead = 0;
const read = async (fn, args = []) => {
  for (let i = 0; i < 30; i++) {
    const gap = 3500 - (Date.now() - lastRead);
    if (gap > 0) await sleep(gap);
    lastRead = Date.now();
    try { return JSON.parse(String(await rd.readContract({ address: st.contract, functionName: fn, args }))); } catch (e) {
      if (i === 29) return { error: "VIEW ERROR " + fn + ": " + errText(e).slice(0, 100) };
      await sleep(/rate|429|limit/i.test(errText(e)) ? 25000 : 10000);
    }
  }
};
const seen = async (id, fn, args = []) => { if (!st.views[id]) { st.views[id] = { fn, args, at: stamp(), out: await read(fn, args) }; save(); } return st.views[id].out; };
const T1 = "The tenant may end this lease early with one month's notice, and the deposit will be returned after the final inspection.";
const T2 = "Either party may end this lease with one month's written notice delivered to the other party's address.";
const T3 = "The landlord will repaint the flat before the tenant moves in, at the landlord's own cost.";
const R1_TENANT = "The deposit is returned after the final inspection whatever it finds, since the clause names no condition.";
const R1_LANDLORD = "The deposit is returned only after a final inspection that finds no damage beyond normal wear.";
const R2_TENANT = "The landlord must pay the tenant double the deposit as a penalty whenever the lease ends early.";
const R2_LANDLORD = "Either side can end the lease by giving one month's written notice; nothing is owed for doing so.";
const R3_TENANT = "The repainting must be finished before the tenant's move-in date, not some time afterwards.";
const SUM = GEN / 5n, BOND = SUM / 10n, WAIT = 600;
const PUT = { landlord: 7n * GEN / 10n, tenant: 2n * GEN / 10n };
for (const k of Object.keys(ROLES)) await fundOnce(k, 1);
if (!st.start) { st.start = {}; for (const k of Object.keys(ROLES)) st.start[k] = String(await balance(acct[k].address)); st.started = new Date().toISOString(); save(); }
console.log(`[${stamp()}] ${Object.keys(ROLES).map((k) => k.toUpperCase().padEnd(9) + st.accounts[k] + "  " + ROLES[k]).join("\n           ")}`);
const policy = await client.landlord.estimateTransactionFees();
ok("the network charges fees (Studio v0.123)", policy?.policy?.enabled === true && BigInt(policy.feeValue) > 0n, `fee deposit quoted ${gen(policy.feeValue)} GEN`);
const ids = st.ids;
const CREDIT = st.credit ? Object.fromEntries(Object.entries(st.credit).map(([k, v]) => [k, BigInt(v)])) : Object.fromEntries(Object.keys(ROLES).map((k) => [k, 0n]));
const count = (id, f) => { if (!st.steps[id].counted) { f(); st.steps[id].counted = true; st.credit = Object.fromEntries(Object.entries(CREDIT).map(([k, v]) => [k, String(v)])); save(); } };
const winnerOf = (final) => (final === "drafter" ? "landlord" : ["other", "contra"].includes(final) ? "tenant" : "");

const d = await deploy("deploy", "landlord");
st.contract = need(d.address, "the contract address"); save();
ok("LANDLORD deploys contracts/contra.py", d.status === "FINALIZED" && d.applied, `${tally(d.votes)}  ${st.contract}`);
for (const who of Object.keys(PUT)) {
  const r = await call("deposit_" + who, who, "deposit", [], { value: PUT[who] });
  if (done(r)) count("deposit_" + who, () => { CREDIT[who] += PUT[who]; });
  ok(`${who.toUpperCase()} deposits ${gen(PUT[who])} GEN of credit`, done(r) && r.j?.ok === true && feeOk(r), votes(r));
}
for (const [key, clause] of [["T1", T1], ["T2", T2], ["T3", T3]]) {
  const r = await call("register_" + key, "landlord", "register", [clause, st.accounts.tenant, SUM, WAIT]);
  ids[key] = need(r.j?.term, key + "'s id"); save();
  if (done(r)) count("register_" + key, () => { CREDIT.landlord -= SUM; });
  ok(`LANDLORD registers ${ids[key]} with TENANT, holding 0.2 GEN`, done(r) && r.j?.amount === String(SUM) && feeOk(r), votes(r));
}
const sx = await call("strangerDisputes", "stranger", "dispute", [ids.T1, R1_TENANT]);
ok("STRANGER disputes a clause it is no party to: refused", refused(sx, "only the drafter or the other party"), sx.msg.slice(0, 120));

// a dispute opened by TENANT and answered by LANDLORD, then its money
const ruled = async (key, tenantReading, landlordReading, written) => {
  const x = await call("dispute_" + key, "tenant", "dispute", [ids[key], tenantReading]);
  ids["X" + key] = need(x.j?.dispute, key + "'s dispute"); save();
  if (done(x)) count("dispute_" + key, () => { CREDIT.tenant -= BOND; });
  ok(`TENANT disputes ${ids[key]}: ${ids["X" + key]}, 0.02 GEN bond held`, done(x) && x.j?.bond === String(BOND), votes(x));
  const a = await call("answer_" + key, "landlord", "answer", [ids["X" + key], landlordReading]);
  if (done(a)) count("answer_" + key, () => { CREDIT.landlord -= BOND; if (a.j?.state === "settled") { CREDIT.landlord += BOND; CREDIT.tenant += BOND; } });
  ok(`LANDLORD answers ${ids["X" + key]}: ${a.j?.outcome} ${a.j?.mask} (written to be ${written})`, done(a) && a.j?.outcome === written, `${votes(a)}  ${a.msg.slice(0, 220)}`);
  return a;
};
const settled = (key, final) => count(key, () => { const w = winnerOf(final); if (w) CREDIT[w] += SUM + 2n * BOND; });

const a1 = await ruled("T1", R1_TENANT, R1_LANDLORD, "contra");
if (a1.j?.state === "pending") {
  ids.X1end = a1.j?.appeal_end; save();
  const early = await call("settle1early", "tenant", "settle", [ids.XT1]);
  ok("TENANT, the winner, may not settle early: only the loser waives", refused(early, "only the"), early.msg.slice(0, 140));
  const s = await call("settle1", "landlord", "settle", [ids.XT1]);
  if (done(s)) settled("settle1", s.j?.final);
  ok(`LANDLORD settles ${ids.XT1} at once, waiving its appeal: ${s.j?.final}, the sum and both bonds to ${winnerOf(s.j?.final)}`, done(s) && s.j?.settled_by === "waived", votes(s));
}
const a2 = await ruled("T2", R2_TENANT, R2_LANDLORD, "drafter");
if (a2.j?.state === "pending") {
  const loser = winnerOf(a2.j?.outcome) === "landlord" ? "tenant" : "landlord";
  const s = await call("settle2", loser, "settle", [ids.XT2]);
  if (done(s)) settled("settle2", s.j?.final);
  ok(`${loser.toUpperCase()} settles ${ids.XT2} at once: ${s.j?.final}`, done(s) && s.j?.settled_by === "waived", votes(s));
}
const x3 = await call("dispute_T3", "tenant", "dispute", [ids.T3, R3_TENANT]);
ids.XT3 = need(x3.j?.dispute, "T3's dispute"); ids.X3end = x3.j?.answer_end; save();
if (done(x3)) count("dispute_T3", () => { CREDIT.tenant -= BOND; });
ok(`TENANT disputes ${ids.T3}; LANDLORD never answers`, done(x3), votes(x3));
const df0 = await call("default3early", "stranger", "default", [ids.XT3]);
ok("STRANGER calls default inside the response window: refused", refused(df0, "may be answered"), df0.msg.slice(0, 120));
for (;;) {
  const row = await read("ruling", [ids.XT3]);
  const now = Math.floor(Date.now() / 1000);
  const left = Number(ids.X3end) - now;
  if (st.steps.default3?.done || left <= -30) break;
  console.log(`      [${stamp()}] waiting ${left + 40} s for ${ids.XT3}'s response window (${row.state})`);
  await sleep((left + 40) * 1000);
}
const df = await call("default3", "stranger", "default", [ids.XT3]);
if (done(df)) count("default3", () => { CREDIT.tenant += SUM + BOND; });
ok(`STRANGER calls default(${ids.XT3}) once the window closed: TENANT wins with no model asked`, done(df) && df.j?.winner === "other", `${votes(df)}  ${df.msg.slice(0, 160)}`);

const t1 = await seen("termT1", "term", [ids.T1]);
ok(`term(${ids.T1}): done`, t1.status === "done", JSON.stringify({ status: t1.status, winner: t1.winner }));
const rules = await seen("rules", "rules", []);
ok("rules(): the question word for word and BB read against the drafter", String(rules.question).startsWith("Does the CLAUSE's wording reasonably bear") && String(rules.outcomes?.BB).startsWith("contra"), Object.keys(rules).join(","));
const file = readFileSync(FILE);
const chain = Buffer.from(String(await rpc("gen_getContractCode", [st.contract])), "base64");
st.code = { address: st.contract, bytes: chain.length, sha256: sha(chain), identical: Buffer.compare(chain, file) === 0 }; save();
ok(`the code deployed at ${st.contract} is byte for byte contracts/contra.py`, st.code.identical, `${chain.length} bytes, sha256 ${st.code.sha256}`);
const before = await read("stats", []);
let held = await balance(st.contract);
if (String(held) !== before.balance_owed) { await sleep(8000); held = await balance(st.contract); }
ok("before the withdrawals the contract holds exactly what it owes, nothing held", String(held) === before.balance_owed && before.held === "0", `${gen(held)} GEN held, ${gen(before.balance_owed)} owed`);
for (const who of ["landlord", "tenant"]) {
  if (CREDIT[who] <= 0n) continue;
  const r = await call("withdraw_" + who, who, "withdraw", []);
  ok(`${who.toUpperCase()} withdraws its ${gen(CREDIT[who])} GEN of credit`, done(r) && r.j?.withdrawn === String(CREDIT[who]) && feeOk(r), votes(r));
}
const after = await read("stats", []);
held = await balance(st.contract);
if (held !== 0n) { await sleep(8000); held = await balance(st.contract); }
ok("the contract ends holding nothing and owing nothing", held === 0n && after.balance_owed === "0", `${held} held, ${after.balance_owed} owed`);
st.end = {}; for (const k of Object.keys(ROLES)) st.end[k] = String(await balance(acct[k].address));
st.ended = new Date().toISOString(); save();
const table = {}, fees = {};
for (const k of Object.keys(ROLES)) { table[k] = 0n; fees[k] = 0n; }
for (const id of st.order) { const s = st.steps[id]; for (const t of s.tries) { table[s.who] += BigInt(t.moved); fees[s.who] += BigInt(t.fee); } }
const WANT = { landlord: CREDIT.landlord - PUT.landlord, tenant: CREDIT.tenant - PUT.tenant, stranger: 0n };
st.money = Object.fromEntries(Object.keys(ROLES).map((k) => [k, { moved: String(table[k]), want: String(WANT[k]), fees: String(fees[k]), net: String(BigInt(st.end[k]) - BigInt(st.start[k])) }])); save();
ok("the money table: every account moved exactly what the rulings decided, less only its own fees",
  Object.keys(ROLES).every((k) => table[k] === WANT[k] && BigInt(st.end[k]) - BigInt(st.start[k]) === table[k] - fees[k]),
  Object.keys(ROLES).map((k) => `${k.toUpperCase()} ${gen(table[k])} (fees ${gen(fees[k])})`).join("  "));
st.checks = { pass, fail }; save();
console.log(`\n${pass} passed, ${fail} failed`);
console.log(`Contra: ${st.contract}  ${EXPLORER}/address/${st.contract}`);
for (const id of st.order) { const s = st.steps[id], j = jsonOf(s.tries.at(-1)?.msg || ""); if (["answer", "appeal"].includes(s.fn) && j?.mask) console.log(`${id.padEnd(12)} ${s.tries.map((t) => t.tx + " " + tally(t.votes)).join(" | ")}  ${j.outcome || j.result} ${j.mask}`); }
console.log("record:", RECORD.split("/").pop(), "(next to the state file; it carries no key)");
process.exit(fail ? 1 : 0);
