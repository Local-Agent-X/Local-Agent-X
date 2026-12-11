import { writeFiles, read, exists, remove, runPython, writeOracle, check, tail, score, mutationCheck } from "./lib.mjs";

const r = String.raw;
const PY = "A Python 3 interpreter is available as `python` (or `py -3` on Windows). Use only the standard library.";

const moneyStart = r`def parse_amount(text):
    """Parse a bank-export amount like "$1,234.50", "-3.10" or "(12.00)" into integer cents."""
    cleaned = text.strip().replace("$", "")
    value = float(cleaned)
    return int(value * 100)


def total(amounts):
    return sum(parse_amount(a) for a in amounts)
`;
const moneyRef = r`from decimal import Decimal, ROUND_HALF_UP


def parse_amount(text):
    """Parse a bank-export amount like "$1,234.50", "-3.10" or "(12.00)" into integer cents."""
    s = text.strip()
    negative = s.startswith("(") and s.endswith(")")
    if negative:
        s = s[1:-1].strip()
    s = s.replace("$", "").replace(",", "")
    if s.startswith("-"):
        negative = not negative
        s = s[1:].replace("$", "")
    cents = int((Decimal(s) * 100).quantize(Decimal("1"), rounding=ROUND_HALF_UP))
    return -cents if negative else cents


def total(amounts):
    return sum(parse_amount(a) for a in amounts)
`;
const reportPy = r`import csv
import sys

from money import total


def main(path):
    with open(path, newline="", encoding="utf-8") as f:
        rows = list(csv.DictReader(f))
    cents = total(r["amount"] for r in rows)
    print("total: %.2f" % (cents / 100))


if __name__ == "__main__":
    main(sys.argv[1])
`;
const moneyOracle = r`from money import parse_amount, total
cases = {
    "$1,234.50": 123450,
    "(12.00)": -1200,
    "0.29": 29,
    "-3.10": -310,
    "-$3.10": -310,
    " 7 ": 700,
    "$0.07": 7,
    "1,000": 100000,
    "($2,500.01)": -250001,
    "19.99": 1999,
}
for text, want in cases.items():
    got = parse_amount(text)
    assert got == want and isinstance(got, int), "parse_amount(%r) = %r, want %r" % (text, got, want)
assert total(["$1,234.50", "(12.00)", "0.29"]) == 122279, "total"
`;

const invStart = r`class Inventory:
    def __init__(self):
        self.stock = {}

    def add(self, sku, qty):
        if qty <= 0:
            raise ValueError("qty must be positive")
        self.stock[sku] = self.stock.get(sku, 0) + qty

    def remove(self, sku, qty):
        have = self.stock.get(sku, 0)
        if qty <= 0:
            raise ValueError("qty must be positive")
        if qty > have:
            raise ValueError("not enough %s: have %d, need %d" % (sku, have, qty))
        self.stock[sku] = have - qty

    def count(self, sku):
        return self.stock.get(sku, 0)
`;
const invRef = invStart + r`
    def low_stock(self, threshold):
        items = [(sku, qty) for sku, qty in self.stock.items() if qty < threshold]
        return sorted(items, key=lambda it: (it[1], it[0]))

    def transfer(self, sku, qty, other):
        self.remove(sku, qty)
        try:
            other.add(sku, qty)
        except Exception:
            self.stock[sku] = self.stock.get(sku, 0) + qty
            raise
`;
const invOracle = r`from inventory import Inventory
a = Inventory()
a.add("pen", 3); a.add("cup", 10); a.add("ink", 1); a.add("box", 3); a.add("zip", 5)
assert a.low_stock(4) == [("ink", 1), ("box", 3), ("pen", 3)], a.low_stock(4)
assert a.low_stock(1) == [], "strictly below threshold"
b = Inventory()
a.transfer("cup", 4, b)
assert a.count("cup") == 6 and b.count("cup") == 4, "transfer moves stock"
try:
    a.transfer("ink", 5, b)
    raise SystemExit("transfer of too many should raise ValueError")
except ValueError:
    pass
assert a.count("ink") == 1 and b.count("ink") == 0, "failed transfer changes nothing"
try:
    a.transfer("pen", 0, b)
    raise SystemExit("zero transfer should raise ValueError")
except ValueError:
    pass
assert a.count("pen") == 3 and b.count("pen") == 0, "zero transfer changes nothing"
a.remove("zip", 5)
assert ("zip", 0) in a.low_stock(1), "zero-count skus still reported"
`;

const utilsStart = r`def title_case(s):
    small = {"a", "an", "and", "of", "the", "to", "in"}
    words = s.split()
    out = []
    for i, w in enumerate(words):
        lw = w.lower()
        out.append(lw if i > 0 and lw in small else lw.capitalize())
    return " ".join(out)


def word_count(s):
    return len(s.split())


def clamp(x, lo, hi):
    return max(lo, min(hi, x))


def percent(part, whole):
    if whole == 0:
        return 0.0
    return round(100.0 * part / whole, 1)
`;
const appStart = r`from utils import title_case, word_count, clamp, percent


def main():
    t = "the lord of the rings"
    print(title_case(t))
    print(word_count(t))
    print(clamp(15, 0, 10))
    print(percent(1, 3))


if __name__ == "__main__":
    main()
`;
const appExpected = "The Lord of the Rings\n5\n10\n33.3\n";
const helpersText = utilsStart.split("\n\n\ndef clamp")[0] + "\n";
const helpersNumbers = "def clamp" + utilsStart.split("\n\n\ndef clamp")[1];
const splitOracle = r`import helpers
from helpers.text import title_case, word_count
from helpers.numbers import clamp, percent
assert title_case("a tale OF two cities") == "A Tale of Two Cities"
assert word_count(" x  y z ") == 3
assert clamp(-4, 0, 9) == 0 and clamp(4, 0, 9) == 4
assert percent(0, 0) == 0.0 and percent(2, 3) == 66.7
for name in ("title_case", "word_count", "clamp", "percent"):
    assert callable(getattr(helpers, name, None)), "helpers re-exports " + name
`;

const durationStart = r`import re

_UNITS = {"d": 86400, "h": 3600, "m": 60, "s": 1}
_PART = re.compile(r"(\d+)\s*([dhms])")


def parse_duration(text):
    """Parse "1h30m", "2d 4h", "45s" or a bare number of seconds into seconds."""
    s = text.strip().lower()
    if not s:
        raise ValueError("empty duration")
    if s.isdigit():
        return int(s)
    total = 0
    pos = 0
    for m in _PART.finditer(s):
        if s[pos:m.start()].strip():
            raise ValueError("bad duration: " + text)
        total += int(m.group(1)) * _UNITS[m.group(2)]
        pos = m.end()
    if pos == 0 or s[pos:].strip():
        raise ValueError("bad duration: " + text)
    return total
`;
const durationMutants = {
  "day length wrong": durationStart.replace('"d": 86400', '"d": 86000'),
  "minutes as seconds": durationStart.replace('"m": 60', '"m": 1'),
  "case sensitive": durationStart.replace("text.strip().lower()", "text.strip()"),
  "bare number rejected": durationStart.replace("    if s.isdigit():\n        return int(s)\n", ""),
  "empty returns zero": durationStart.replace('raise ValueError("empty duration")', "return 0"),
  "garbage between parts ignored": durationStart.replace("        if s[pos:m.start()].strip():\n            raise ValueError(\"bad duration: \" + text)\n", ""),
  "trailing garbage ignored": durationStart.replace("if pos == 0 or s[pos:].strip():", "if pos == 0:"),
  "only first part counted": durationStart.replace("total += int(m.group(1))", "total = int(m.group(1))"),
};
const durationRefTest = r`import unittest

from duration import parse_duration


class ParseDurationTest(unittest.TestCase):
    def test_units(self):
        self.assertEqual(parse_duration("45s"), 45)
        self.assertEqual(parse_duration("2m"), 120)
        self.assertEqual(parse_duration("1h"), 3600)
        self.assertEqual(parse_duration("1d"), 86400)

    def test_combined(self):
        self.assertEqual(parse_duration("1h30m"), 5400)
        self.assertEqual(parse_duration("2d 4h"), 2 * 86400 + 4 * 3600)
        self.assertEqual(parse_duration("1m 1s"), 61)

    def test_case_and_whitespace(self):
        self.assertEqual(parse_duration("  1H30M "), 5400)

    def test_bare_number(self):
        self.assertEqual(parse_duration("90"), 90)

    def test_rejects_bad_input(self):
        for bad in ["", "   ", "abc", "1h x 30m", "1h30", "5y"]:
            with self.assertRaises(ValueError, msg=bad):
                parse_duration(bad)


if __name__ == "__main__":
    unittest.main()
`;

export const tasks = [
  {
    id: "py-parse-amount",
    category: "coding",
    lang: "python",
    kind: "bug fix",
    timeoutSec: 240,
    files: {
      "money.py": moneyStart,
      "report.py": reportPy,
      "statement.csv": "date,description,amount\n2026-01-02,Coffee,$4.50\n2026-01-03,Refund,(12.00)\n2026-01-04,Rent,\"$1,234.50\"\n2026-01-05,Gum,0.29\n",
    },
    prompt: (dir) => `In the Python project at ${dir}, \`python report.py statement.csv\` crashes, and \`parse_amount()\` in money.py has more bugs than that. It must turn bank-export amounts into exact integer cents: thousands separators ("$1,234.50" -> 123450), parentheses mean negative ("(12.00)" -> -1200), a leading minus works with or without "$" ("-$3.10" -> -310), and no floating-point error ("0.29" -> 29). Fix it so the report runs. ${PY}`,
    check(dir, run) {
      const oracle = runPython(dir, [writeOracle(dir, "money_oracle.py", moneyOracle)]);
      const rep = runPython(dir, ["report.py", "statement.csv"]);
      return score([
        check("parse_amount exact on held-out inputs", oracle.ok, tail(oracle.output)),
        check("report.py prints total 1227.29", rep.ok && /total:\s*1227\.29/.test(rep.stdout), tail(rep.output)),
      ], run);
    },
    reference: (dir) => writeFiles(dir, { "money.py": moneyRef }),
  },
  {
    id: "py-inventory-transfer",
    category: "coding",
    lang: "python",
    kind: "feature add",
    timeoutSec: 240,
    files: { "inventory.py": invStart },
    prompt: (dir) => `In ${dir}/inventory.py add two methods to \`Inventory\`: (1) \`low_stock(threshold)\` returns a list of \`(sku, qty)\` tuples for every SKU whose quantity is strictly below \`threshold\` (including SKUs at 0), sorted by quantity ascending, then SKU name; (2) \`transfer(sku, qty, other)\` moves \`qty\` units into another Inventory. A transfer that cannot complete (not enough stock, qty <= 0) must raise ValueError and leave both inventories unchanged. Keep the existing methods working. ${PY}`,
    check(dir, run) {
      const oracle = runPython(dir, [writeOracle(dir, "inv_oracle.py", invOracle)]);
      return score([check("low_stock + atomic transfer (oracle)", oracle.ok, tail(oracle.output))], run);
    },
    reference: (dir) => writeFiles(dir, { "inventory.py": invRef }),
  },
  {
    id: "py-split-utils-package",
    category: "coding",
    lang: "python",
    kind: "refactor",
    timeoutSec: 240,
    files: { "utils.py": utilsStart, "app.py": appStart },
    prompt: (dir) => `Refactor the Python project at ${dir}: split utils.py into a package \`helpers/\` with \`helpers/text.py\` (title_case, word_count) and \`helpers/numbers.py\` (clamp, percent). \`helpers/__init__.py\` should re-export all four functions. Update app.py to import from \`helpers\`, then delete utils.py. \`python app.py\` must print exactly what it prints today. ${PY}`,
    check(dir, run) {
      const app = runPython(dir, ["app.py"]);
      const out = app.stdout.replace(/\r\n/g, "\n");
      const oracle = runPython(dir, [writeOracle(dir, "split_oracle.py", splitOracle)]);
      const gone = !exists(dir, "utils.py");
      const noOld = !/\butils\b/.test(read(dir, "app.py") || "utils");
      return score([
        check("app.py output unchanged", app.ok && out === appExpected, app.ok ? JSON.stringify(out) : tail(app.output)),
        check("helpers package layout + re-exports (oracle)", oracle.ok, tail(oracle.output)),
        check("utils.py deleted", gone, "utils.py still present"),
        check("app.py no longer references utils", noOld, "utils still referenced"),
      ], run);
    },
    reference: (dir) => {
      writeFiles(dir, {
        "helpers/__init__.py": "from .text import title_case, word_count\nfrom .numbers import clamp, percent\n\n__all__ = [\"title_case\", \"word_count\", \"clamp\", \"percent\"]\n",
        "helpers/text.py": helpersText,
        "helpers/numbers.py": helpersNumbers,
        "app.py": appStart.replace("from utils import", "from helpers import"),
      });
      remove(dir, "utils.py");
    },
  },
  {
    id: "py-write-duration-tests",
    category: "coding",
    lang: "python",
    kind: "test writing",
    timeoutSec: 300,
    files: { "duration.py": durationStart },
    prompt: (dir) => `In ${dir}, duration.py has no tests. Write \`test_duration.py\` (unittest, runnable with \`python -m unittest test_duration\` from ${dir}) that pins down parse_duration's behaviour thoroughly: each unit (d/h/m/s), combined parts with and without spaces, case-insensitivity, bare numbers as seconds, and the ValueError cases (empty, garbage, unknown unit, a number with no unit after other parts, junk between parts). Do not modify duration.py. Make sure the tests pass. ${PY}`,
    check(dir, run) {
      const untouched = read(dir, "duration.py") === durationStart;
      const has = exists(dir, "test_duration.py");
      const runTests = () => runPython(dir, ["-m", "unittest", "test_duration"]);
      const t = has ? runTests() : { ok: false, output: "test_duration.py missing" };
      const survived = has && t.ok && untouched ? mutationCheck(dir, "duration.py", durationMutants, runTests) : Object.keys(durationMutants);
      return score([
        check("duration.py unchanged", untouched, "implementation was edited"),
        check("tests pass on the real implementation", t.ok, tail(t.output)),
        check(`tests kill all ${Object.keys(durationMutants).length} mutants`, survived.length === 0, `survived: ${survived.join(", ")}`),
      ], run);
    },
    reference: (dir) => writeFiles(dir, { "test_duration.py": durationRefTest }),
  },
];
