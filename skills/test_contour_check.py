"""Tests of contour-check.py's --scope and --plan, on the order-management example.

    python3 skills/test_contour_check.py
"""
import importlib.util
import os
import shutil
import tempfile
import unittest
import yaml

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
spec = importlib.util.spec_from_file_location("contour_check", os.path.join(ROOT, "skills", "contour-check.py"))
cc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cc)
CHANGE = os.path.join(ROOT, "example", "openspec", "changes", "add-cancellation-window")


def record(amended=False):
    with open(os.path.join(ROOT, "example", "order-management.yaml")) as f:
        model = yaml.safe_load(f)
    if amended:  # the part of the change's record delta that the check can see
        model["Requirement"].append({"name": "Cancellation Window", "description": "24 hours"})
        next(f for f in model["System"]["functions"] if f["name"] == "Cancel Own Order")["requirements"] = ["Cancellation Window"]
    return model


def run(directory, amended=False):
    model, effective = record(amended), {}
    cc.check(model, None, effective)
    plan, findings = cc.read_plan(directory)
    report = cc.check_plan(plan, model, effective)
    report["problems"] = findings + report["problems"]
    return report


class Plans(unittest.TestCase):
    def setUp(self):
        self.dir = os.path.join(tempfile.mkdtemp(), "change")
        self.addCleanup(shutil.rmtree, os.path.dirname(self.dir))
        shutil.copytree(CHANGE, self.dir)

    def edit(self, name, old, new):
        path = os.path.join(self.dir, name)
        with open(path) as f:
            text = f.read()
        self.assertIn(old, text)
        with open(path, "w") as f:
            f.write(text.replace(old, new, 1))

    def problems(self):
        return run(self.dir)["problems"]

    def test_the_example_agrees_and_waits_only_for_its_record_change(self):
        self.assertEqual(run(CHANGE), {"problems": [], "pending": ["Requirement 'Cancellation Window' is not in the record yet."], "notListed": []})
        self.assertEqual(run(CHANGE, amended=True), {"problems": [], "pending": [], "notListed": []})

    def test_a_name_the_record_does_not_have(self):
        self.edit("proposal.md", "- Function `Place Order`", "- Function `Place An Order`")
        self.assertIn("The record has no Function named 'Place An Order'.", self.problems())

    def test_a_rule_left_out(self):
        self.edit("proposal.md", "| Guardrail `Own Orders Only` | `Customer API` | Actor Customer |\n", "")
        self.assertEqual(self.problems(), ["Guardrail 'Own Orders Only' binds 'Customer API' (from Actor Customer), but the plan does not say so."])

    def test_a_rule_that_does_not_bind(self):
        self.edit("proposal.md", "| Guardrail `Own Orders Only` | `Customer API` |", "| Guardrail `Own Orders Only` | `Customer API`, `Order` |")
        self.assertEqual(self.problems(), ["Guardrail 'Own Orders Only' does not bind 'Order'."])

    def test_an_affected_element_left_out_is_something_to_look_at(self):
        self.edit("proposal.md", "- Interface `Order gRPC`: returns `Order`\n", "")
        self.edit("proposal.md", "| Requirement `Service To Service` | `Order gRPC` | Actor Billing |\n", "")
        r = run(self.dir)
        self.assertEqual(r["problems"], [])
        self.assertEqual(r["notListed"], [{"name": "Order gRPC", "elementType": "Interface", "because": ["its contract names Order"]}])

    def test_a_spec_that_names_no_function_or_a_wrong_one(self):
        self.edit("specs/order-cancellation/spec.md", "Contour: Cancel Own Order\n", "")
        self.edit("specs/order-cancellation/spec.md", "Contour: Place Order", "Contour: Order")
        self.assertEqual(self.problems(), ["Spec requirement 'Customers cancel within 24 hours' names no Contour Function.",
                                           "Spec requirement 'The order time is recorded' names 'Order', which is a DataObject, not a Function."])

    def test_lines_it_cannot_read_are_said_not_skipped(self):
        self.edit("proposal.md", "- Function `Fetch Order`: returns", "- `Fetch Order` returns")
        self.edit("proposal.md", "| Guardrail `All Or Nothing` | all |", "| Guardrail `All Or Nothing` | every element |")
        self.assertEqual(len([p for p in self.problems() if p.startswith("Cannot read this")]), 2)

    def test_no_contour_record_section(self):
        self.edit("proposal.md", "## Contour record", "## Something else")
        self.assertIn("proposal.md has no \"## Contour record\" section.", self.problems())


if __name__ == "__main__":
    unittest.main()
