# Contra

*Contra proferentem* as an Intelligent Contract: when a clause bears two readings, it is read against the party who wrote it.

A drafter registers a clause it wrote, names the other party, and holds the sum the clause is about. If they disagree on what it means, either side opens a dispute with its reading and the other answers with its own. Each side holds a bond of a tenth of the sum. One GenLayer consensus round then reads both readings against the clause.

## The asking

> Does the CLAUSE's wording reasonably bear this reading? `bears`, `does_not_bear` or `unclear`, for each reading.

The model is **never told who drafted the clause or which reading is whose**. The readings are shown as READING_1 and READING_2. The drafter's reading is first in one asking and second in the other, and the answers are mapped back.

| Mask (drafter, other) | Outcome | The sum |
|---|---|---|
| `BN` | clear for the drafter | back to the drafter |
| `NB` | clear for the other party | to the other party |
| `BB` | **ambiguous: read against the drafter** | to the other party |
| `NN` | neither reading | stays held; bonds back; may be disputed again (3 disputes per clause) |
| anything else | unclear | same as neither |

The rule that an ambiguity costs the drafter is applied by **code after consensus**. No wording in a reading can talk the model out of it, because the model is never asked to apply it.

Validators agree only on the whole mask, by exact equality. A model that simply favours READING_1 produces `UU` and moves nothing.

## The rest

- **Winner:** takes the sum and both bonds.
- **Appeal:**
  - The loser may appeal once, inside 10 minutes, staking its bond again.
  - Both readings are read again with the reason fenced as one party's argument.
- **`default`:** a dispute the other side never answers within the response window is decided for its opener. No model is asked.
- **`concede`:** either party may hand the sum to the other at any time no dispute is open.

## Tests

```bash
pip install -r requirements-dev.txt && pytest tests/ -q          # offline, scripted validators
npm ci && node tests/on_chain/smoke.mjs                          # against Studio, throwaway accounts
```


### The on-chain run

One run of `tests/on_chain/smoke.mjs` on Studio (chain 61999), contract
`0xC2d1999335F7f441293dFcDf46E5226c5081F773`: 43 checks, 0 failed
([run-checks.txt](tests/on_chain/run-checks.txt), every transaction in
[run-record.json](tests/on_chain/run-record.json)). T1, written to be
ambiguous, read `BB` and went to the tenant against the drafter; T2, written
to favour the drafter's reading, read `BN`; T3 was never answered and the
tenant won by default with no model asked. The deployed code is byte for byte
`contracts/contra.py`, and the contract held exactly what it owed before the
withdrawals.

## Limits

- The rule decides an ambiguity, not what the parties meant.
- The drafter is whoever registered the clause. A clause both sides wrote together does not belong here.

License: MIT.
