const switchEndsInAbsurd = {
  meta: {
    type: "problem",
    messages: {
      missing:
        "End this switch with `default: return absurd(…)` from effect/Function. The compiler then reports any case it doesn't handle.",
    },
    schema: [],
  },
  create(context) {
    return {
      SwitchStatement(node) {
        const defaultCase = node.cases.find(({ test }) => !test);
        if (defaultCase && onlyReturnsAbsurd(defaultCase, context.sourceCode)) return;

        context.report({ node: defaultCase ?? node, messageId: "missing" });
      },
    };
  },
};

const noRawTestClock = {
  meta: {
    type: "problem",
    messages: {
      raw: "Use `letTimePass` from tests/support/effect.ts. TestClock doesn't wait for promises, so the test can fail on a slow machine.",
    },
    schema: [],
  },
  create(context) {
    return {
      MemberExpression(node) {
        if (!movesTestClock(node, context.sourceCode)) return;

        context.report({ node, messageId: "raw" });
      },
    };
  },
};

/* Helpers */

const onlyReturnsAbsurd = ({ consequent: [statement, ...rest] }, sourceCode) =>
  rest.length === 0 &&
  statement?.type === "ReturnStatement" &&
  statement.argument?.type === "CallExpression" &&
  isEffectAbsurd(statement.argument.callee, sourceCode);

const isEffectAbsurd = (callee, sourceCode) => {
  const imported = findImport(callee, sourceCode);

  return imported?.source === "effect/Function" && imported.name === "absurd";
};

const movesTestClock = ({ object, property }, sourceCode) =>
  ["adjust", "setTime"].includes(property.name) &&
  findImport(object, sourceCode)?.source === "effect/testing/TestClock";

const findImport = (identifier, sourceCode) => {
  const { references } = sourceCode.getScope(identifier);
  const reference = references.find((candidate) => candidate.identifier === identifier);
  const [definition] = reference?.resolved?.defs ?? [];
  if (definition?.type !== "ImportBinding") return;

  return { source: definition.parent.source.value, name: definition.node.imported?.name };
};

export default {
  meta: { name: "warpspeed" },
  rules: {
    "switch-ends-in-absurd": switchEndsInAbsurd,
    "no-raw-test-clock": noRawTestClock,
  },
};
