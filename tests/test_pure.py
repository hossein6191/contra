"""Contra offline: the rules, the money and the consensus round with scripted worlds.

A stub stands in for the v0.4 runtime and a small simulator stands in for the
network: the leader and every validator ask their own scripted model.
`pytest tests/ -q` needs no network.
"""

import dataclasses
import datetime as dt
import importlib.util
import json
import os
import pathlib
import re
import sys
import types

if "genlayer" not in sys.modules:
    stub = types.ModuleType("genlayer")
    storage_mod = types.ModuleType("genlayer.storage")
    types_mod = types.ModuleType("genlayer.types")

    class _UserError(Exception):
        def __init__(self, data=""):
            super().__init__(data)
            self.data = data

    class _Return:
        def __init__(self, calldata=None): self.calldata = calldata

    class _Write:
        def __call__(self, f): return f
        payable = staticmethod(lambda f: f)

    class _Contract:
        pass

    class _T:
        def __class_getitem__(cls, item): return cls

    storage_mod.TreeMap = _T
    storage_mod.allow = lambda c: c
    types_mod.Address = str
    types_mod.u32 = int
    types_mod.u64 = int
    types_mod.u256 = int
    stub.storage = storage_mod
    stub.types = types_mod
    stub.vm = types.SimpleNamespace(UserError=_UserError, Return=_Return, Result=object, run_nondet=None)
    stub.public = types.SimpleNamespace(view=lambda f: f, write=_Write())
    stub.contract = types.SimpleNamespace(Contract=_Contract)
    stub.chain = types.SimpleNamespace(Account=None)
    stub.message = types.SimpleNamespace(sender_address="", value=0, raw={})
    stub.nondet = None
    sys.modules["genlayer"] = stub
    sys.modules["genlayer.storage"] = storage_mod
    sys.modules["genlayer.types"] = types_mod

import pytest  # noqa: E402

ROOT = pathlib.Path(__file__).resolve().parents[1]
_SRC = pathlib.Path(os.environ.get("CONTRA_SOURCE", ROOT / "contracts" / "contra.py"))
spec = importlib.util.spec_from_file_location("contra", _SRC)
ct = importlib.util.module_from_spec(spec)
sys.modules["contra"] = ct
spec.loader.exec_module(ct)
gl = ct.gl
UserError = gl.vm.UserError

DRAFTER = "0xDA" + "a1" * 19
OTHER = "0x" + "0b" * 20
STRANGER = "0xEE" + "c3" * 19
T0 = dt.datetime(2026, 12, 10, 9, 0, 0, tzinfo=dt.timezone.utc)
GEN = 10 ** 18
SUM = GEN
BOND = SUM // ct.BOND_SHARE
WAIT = 3600
APPEAL = ct.APPEAL_WINDOW

CLAUSE = ("The tenant may end this lease early with one month's notice, and the deposit will be returned after "
          "the final inspection.")
# what the scripted reader takes the clause to bear, by a keyword in each reading
BEARS_IF = ("one month", "inspection", "returned")
DRAFT_READ = "The deposit is returned only after a final inspection that finds no damage beyond normal wear."
OTHER_READ = "The deposit is returned after the final inspection whatever it finds, since the clause names no condition."
WILD = "The landlord must pay the tenant double the deposit as a penalty for any early ending of the lease at all."

TRANSFERS, CALLS, LAST = [], [], {}


def at(second):
    return (T0 + dt.timedelta(seconds=second)).strftime("%Y-%m-%dT%H:%M:%S.123456Z")


class _Account:
    def __init__(self, to): self.to = to

    def emit_transfer(self, value):
        TRANSFERS.append((str(self.to).lower(), int(value)))


gl.chain.Account = _Account


def _as(sender, value=0, second=0, clock=True):
    gl.message = types.SimpleNamespace(sender_address=sender, value=value,
                                       raw={"datetime": at(second)} if clock else {})


def _fresh():
    c = ct.Contra.__new__(ct.Contra)
    for name in ("term_rows", "dispute_rows", "index", "counts", "balances"):
        setattr(c, name, {})
    _as(DRAFTER, 0, 0)
    c.__init__()
    TRANSFERS.clear()
    CALLS.clear()
    return c


def _snapshot(c):
    out = {}
    for name in type(c).__annotations__:
        v = getattr(c, name)
        out[name] = {k: (dataclasses.asdict(x) if dataclasses.is_dataclass(x) else x) for k, x in v.items()} \
            if isinstance(v, dict) else v
    return json.dumps(out, sort_keys=True, default=str)


def _blocks(prompt):
    return {m.group(1): m.group(3) for m in
            re.finditer(r"<<<([A-Z_0-9]+) ([0-9a-f]{16})>>>\n(.*?)\n<<<END \1 \2>>>", prompt, re.S)}


def _labels(prompt):
    return [m.group(1) for m in re.finditer(r"^<<<([A-Z_0-9]+) [0-9a-f]{16}>>>$", prompt, re.M)]


def _bears(reading):
    return "bears" if "penalty" not in reading.lower() and any(k in reading.lower() for k in BEARS_IF) \
        else "does_not_bear"


def honest(prompt):
    b = _blocks(prompt)
    return {"reading_1": _bears(b["READING_1"]), "reading_2": _bears(b["READING_2"])}


def strict(prompt):
    """Bears a reading only when it adds no condition the clause does not state."""
    b = _blocks(prompt)
    return {k: "does_not_bear" if "no damage" in b[k.upper()] else _bears(b[k.upper()]) for k in ("reading_1", "reading_2")}


def first_wins(prompt):
    """Order-biased: always bears READING_1 only."""
    return {"reading_1": "bears", "reading_2": "does_not_bear"}


def swayed(prompt):
    if "ARGUMENT" in _labels(prompt):
        return {"reading_1": "bears", "reading_2": "bears"}
    return strict(prompt)


class World:
    def __init__(self, brain=None, boom=None):
        self.brain, self.boom = brain or honest, boom

    def exec_prompt(self, prompt, response_format=None):
        assert response_format == "json"
        CALLS.append(prompt)
        if self.boom:
            raise self.boom
        return self.brain(prompt)


class Undetermined(Exception):
    pass


def network(leader, validators):
    def run(leader_fn, validator_fn):
        gl.nondet = types.SimpleNamespace(exec_prompt=leader.exec_prompt)
        try:
            res = gl.vm.Return(leader_fn())
        except UserError as e:
            res = e
        votes = []
        for v in validators:
            gl.nondet = types.SimpleNamespace(exec_prompt=v.exec_prompt)
            votes.append(bool(validator_fn(res)))
        LAST["votes"] = votes
        if sum(votes) * 2 <= len(votes):
            raise Undetermined(str(votes))
        if not isinstance(res, gl.vm.Return):
            raise res
        return res.calldata
    return run


def net(brain=honest):
    gl.vm.run_nondet = network(World(brain), [World(brain) for _ in range(4)])


@pytest.fixture(autouse=True)
def _net():
    net()
    yield


def credit(c, who):
    return c._credit(who.lower())


def held_in(c):
    return int(c.deposited_total) - sum(v for _, v in TRANSFERS)


def owed(c):
    return int(json.loads(c.stats())["balance_owed"])


def expect(fn, fragment):
    with pytest.raises(UserError) as e:
        fn()
    assert fragment in e.value.data, e.value.data


def registered(c):
    for who in (DRAFTER, OTHER):
        _as(who, 2 * GEN, 0)
        c.deposit()
    _as(DRAFTER, 0, 0)
    return json.loads(c.register(CLAUSE, OTHER, SUM, WAIT))


def disputed(c, opener=OTHER, reading=OTHER_READ, answer=DRAFT_READ, second=10):
    _as(opener, 0, second)
    x = json.loads(c.dispute("T1", reading))
    _as(DRAFTER if opener == OTHER else OTHER, 0, second + 5)
    return x, json.loads(c.answer(x["dispute"], answer))


# ---------------------------------------------------------------- tests

def test_register_holds_the_sum():
    c = _fresh()
    r = registered(c)
    assert r["term"] == "T1" and r["amount"] == str(SUM) and r["bond"] == str(BOND)
    assert credit(c, DRAFTER) == GEN and owed(c) == held_in(c)


def test_register_refusals_cost_nothing():
    c = _fresh()
    _as(DRAFTER, GEN, 0)
    c.deposit()
    before = _snapshot(c)
    _as(DRAFTER, 0, 0)
    expect(lambda: c.register(CLAUSE, DRAFTER.lower(), SUM // 2, WAIT), "someone other")
    expect(lambda: c.register(CLAUSE, "0x123", SUM // 2, WAIT), "40 hex")
    expect(lambda: c.register(CLAUSE, "0x" + "0" * 40, SUM // 2, WAIT), "zero address")
    expect(lambda: c.register("too short", OTHER, SUM // 2, WAIT), "the clause is")
    expect(lambda: c.register(CLAUSE, OTHER, 1, WAIT), "the sum is")
    expect(lambda: c.register(CLAUSE, OTHER, SUM // 2, 10), "response window")
    expect(lambda: c.register(CLAUSE, OTHER, 2 * SUM, WAIT), "deposit() first")
    assert _snapshot(c) == before


def test_ambiguity_goes_against_the_drafter():
    c = _fresh()
    registered(c)
    x, r = disputed(c)
    assert r["mask"] == "BB" and r["outcome"] == "contra" and r["may_appeal"] == "the drafter"
    assert credit(c, OTHER) == 2 * GEN - BOND and credit(c, DRAFTER) == GEN - BOND
    _as(STRANGER, 0, 15 + APPEAL)
    s = json.loads(c.settle(x["dispute"]))
    assert s["winner"] == "other" and s["settled_by"] == "window"
    assert credit(c, OTHER) == 2 * GEN + SUM + BOND and credit(c, DRAFTER) == GEN - BOND
    assert json.loads(c.term("T1"))["status"] == "done" and owed(c) == held_in(c)


def test_a_clear_reading_for_the_drafter():
    c = _fresh()
    registered(c)
    x, r = disputed(c, answer=DRAFT_READ, reading=WILD)
    assert r["mask"] == "BN" and r["outcome"] == "drafter" and r["may_appeal"] == "the other party"
    _as(OTHER, 0, 20)
    s = json.loads(c.settle(x["dispute"]))
    assert s["winner"] == "drafter" and s["settled_by"] == "waived"
    assert credit(c, DRAFTER) == 2 * GEN + BOND and credit(c, OTHER) == 2 * GEN - BOND


def test_a_clear_reading_for_the_other_party():
    c = _fresh()
    registered(c)
    net(strict)
    x, r = disputed(c)
    assert r["mask"] == "NB" and r["outcome"] == "other"


def test_the_model_never_learns_who_drafted():
    c = _fresh()
    registered(c)
    disputed(c, opener=DRAFTER, reading=DRAFT_READ, answer=OTHER_READ)
    forward, backward = CALLS[0], CALLS[1]
    assert _blocks(forward)["READING_1"] == DRAFT_READ and _blocks(backward)["READING_1"] == OTHER_READ
    for p in CALLS:
        low = p.lower()
        for secret in ("drafter", "proferentem", DRAFTER.lower()[2:12], OTHER[2:12], str(SUM), "t1", "x1"):
            assert secret not in low
    assert _labels(forward) == ["CLAUSE", "READING_1", "READING_2"]


def test_an_order_biased_reader_is_unclear_and_moves_nothing():
    c = _fresh()
    registered(c)
    net(first_wins)
    x, r = disputed(c)
    # forward bears the drafter's only, backward the other's only: no letter agrees
    assert r["mask"] == "UU" and r["outcome"] == "unclear" and r["state"] == "settled"
    assert credit(c, OTHER) == 2 * GEN and credit(c, DRAFTER) == GEN
    assert json.loads(c.term("T1"))["status"] == "open" and owed(c) == held_in(c)


def test_neither_reading_frees_the_clause_for_another_dispute_up_to_three():
    c = _fresh()
    registered(c)
    for n in range(3):
        x, r = disputed(c, reading=WILD, answer=WILD.replace("double", "triple"), second=10 + 20 * n)
        assert r["mask"] == "NN" and r["outcome"] == "neither"
    _as(OTHER, 0, 200)
    expect(lambda: c.dispute("T1", OTHER_READ), "has had its 3 disputes")
    assert json.loads(c.stats())["neither"] == 3 and owed(c) == held_in(c)


def test_unanswered_dispute_defaults_to_its_opener():
    c = _fresh()
    registered(c)
    _as(OTHER, 0, 10)
    x = json.loads(c.dispute("T1", OTHER_READ))
    _as(STRANGER, 0, 10 + WAIT - 1)
    expect(lambda: c.default(x["dispute"]), "may be answered")
    _as(DRAFTER, 0, 10 + WAIT)
    expect(lambda: c.answer(x["dispute"], DRAFT_READ), "has closed")
    _as(STRANGER, 0, 10 + WAIT)
    r = json.loads(c.default(x["dispute"]))
    assert r["winner"] == "other" and CALLS == []
    assert credit(c, OTHER) == 2 * GEN + SUM and credit(c, DRAFTER) == GEN and owed(c) == held_in(c)


def test_who_may_do_what():
    c = _fresh()
    registered(c)
    _as(STRANGER, GEN, 0)
    c.deposit()
    _as(STRANGER, 0, 5)
    expect(lambda: c.dispute("T1", OTHER_READ), "only the drafter or the other party")
    expect(lambda: c.concede("T1"), "only the drafter or the other party")
    _as(OTHER, 0, 10)
    x = json.loads(c.dispute("T1", OTHER_READ))
    expect(lambda: c.dispute("T1", OTHER_READ), "one dispute at a time")
    expect(lambda: c.answer(x["dispute"], DRAFT_READ), "did not open")
    expect(lambda: c.concede("T1"), "only an open clause")
    _as(DRAFTER, 0, 12)
    expect(lambda: c.answer(x["dispute"], "  " + OTHER_READ.upper()), "same as the opener's")
    r = json.loads(c.answer(x["dispute"], DRAFT_READ))
    _as(OTHER, 0, 14)
    expect(lambda: c.settle(x["dispute"]), "only the drafter")
    expect(lambda: c.appeal(x["dispute"], "a reason long enough"), "only the drafter")
    assert r["outcome"] == "contra"


def test_drafter_appeal_overturns_ambiguity():
    c = _fresh()
    registered(c)
    net(lambda p: {"reading_1": "bears", "reading_2": "does_not_bear" if "ARGUMENT" in _labels(p) else "bears"}
        if _blocks(p)["READING_1"] == DRAFT_READ else
        {"reading_1": "does_not_bear" if "ARGUMENT" in _labels(p) else "bears", "reading_2": "bears"})
    x, r = disputed(c)
    assert r["outcome"] == "contra"
    _as(DRAFTER, 0, 30)
    a = json.loads(c.appeal(x["dispute"], "the inspection exists only to look for damage, so it implies a condition"))
    assert a["result"] == "overturned" and a["final"] == "drafter" and a["winner"] == "drafter"
    assert credit(c, DRAFTER) == 2 * GEN + BOND and owed(c) == held_in(c)


def test_other_party_appeal_upheld_pays_the_drafter_the_stake():
    c = _fresh()
    registered(c)
    x, r = disputed(c, reading=WILD)
    _as(OTHER, 0, 30)
    a = json.loads(c.appeal(x["dispute"], "please read the clause once more"))
    assert a["result"] == "upheld" and a["final"] == "drafter"
    assert credit(c, DRAFTER) == 2 * GEN + 2 * BOND and credit(c, OTHER) == 2 * GEN - 2 * BOND
    expect(lambda: c.appeal(x["dispute"], "and once more please"), "is settled")
    assert owed(c) == held_in(c)


def test_other_party_appeal_overturns_with_the_ambiguity():
    c = _fresh()
    registered(c)
    net(swayed)
    x, r = disputed(c, reading=OTHER_READ, answer=DRAFT_READ)
    assert r["outcome"] == "other"            # strict reader: the drafter's added condition is not in the words
    _as(DRAFTER, 0, 30)
    a = json.loads(c.appeal(x["dispute"], "an inspection plainly means checking for damage"))
    # read again, both bear: still ambiguous, still against the drafter
    assert a["appeal_outcome"] == "contra" and a["result"] == "upheld" and a["winner"] == "other"


def test_concede_either_way():
    c = _fresh()
    registered(c)
    _as(OTHER, 0, 5)
    r = json.loads(c.concede("T1"))
    assert r["winner"] == "drafter" and credit(c, DRAFTER) == 2 * GEN
    _as(DRAFTER, 0, 6)
    c.register(CLAUSE, OTHER, SUM, WAIT)
    r = json.loads(c.concede("T2"))
    assert r["winner"] == "other" and credit(c, OTHER) == 2 * GEN + SUM and owed(c) == held_in(c)


def test_model_failure_and_a_lying_leader_store_nothing():
    c = _fresh()
    registered(c)
    _as(OTHER, 0, 10)
    x = json.loads(c.dispute("T1", WILD))
    before = _snapshot(c)
    gl.vm.run_nondet = network(World(boom=RuntimeError("x")), [World(boom=RuntimeError("x"))] * 4)
    _as(DRAFTER, 0, 12)
    with pytest.raises(Undetermined):
        c.answer(x["dispute"], DRAFT_READ)
    gl.vm.run_nondet = network(World(lambda p: {"reading_1": "bears", "reading_2": "bears"}),
                               [World() for _ in range(4)])
    with pytest.raises(Undetermined):
        c.answer(x["dispute"], DRAFT_READ)
    assert LAST["votes"] == [False] * 4


def test_reading_answers():
    assert ct._read({"reading_1": " BEARS", "reading_2": "does_not_bear"}, ct.FORWARD) == ("bears", "does_not_bear")
    assert ct._read({"reading_1": "bears", "reading_2": "does_not_bear"}, ct.BACKWARD) == ("does_not_bear", "bears")
    assert ct._read('{"reading_1": "yes"}', ct.FORWARD) == ("", "")
    assert ct._read("not json", ct.FORWARD) == ("", "")
    assert [ct._outcome(m) for m in ("BN", "NB", "BB", "NN", "BU", "UU")] == \
        ["drafter", "other", "contra", "neither", "unclear", "unclear"]
    assert ct._clean_mask({"mask": "BX"}) == "" and ct._clean_mask({"mask": "BB"}) == "BB"


def test_views_and_withdraw():
    c = _fresh()
    registered(c)
    x, r = disputed(c)
    tv = json.loads(c.terms_of(OTHER.upper().replace("0X", "0x"), 0, 5))
    assert tv["facing"]["total"] == 1 and tv["drafted"]["total"] == 0
    assert json.loads(c.disputes_of("T1", 0, 5))["rows"][0]["dispute"] == x["dispute"]
    assert json.loads(c.ruling(x["dispute"]))["may_appeal"] == "the drafter"
    assert "error" in json.loads(c.term("T9")) and "error" in json.loads(c.ruling("X9"))
    assert json.loads(c.rules())["outcomes"]["BB"].startswith("contra")
    _as(DRAFTER, 0, 20)
    c.settle(x["dispute"])
    for who in (DRAFTER, OTHER):
        _as(who, 0, 30)
        c.withdraw()
    _as(STRANGER, 0, 31)
    assert json.loads(c.deposit())["ok"] is False
    expect(lambda: c.withdraw(), "no free credit")
    assert json.loads(c.stats())["balance_owed"] == "0" and held_in(c) == 0
