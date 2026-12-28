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

/* Helpers */

const onlyReturnsAbsurd = ({ consequent: [statement, ...rest] }, sourceCode) =>
  rest.length === 0 &&
  statement?.type === "ReturnStatement" &&
  statement.argument?.type === "CallExpression" &&
  isEffectAbsurd(statement.argument.callee, sourceCode);

const isEffectAbsurd = (callee, sourceCode) => {
  const { references } = sourceCode.getScope(callee);
  const reference = references.find(({ identifier }) => identifier === callee);
  const [definition] = reference?.resolved?.defs ?? [];

  return (
    definition?.type === "ImportBinding" &&
    definition.parent.source.value === "effect/Function" &&
    definition.node.imported?.name === "absurd"
  );
};

export default {
  meta: { name: "warpspeed" },
  rules: { "switch-ends-in-absurd": switchEndsInAbsurd },
};
