// A form an MCP server asks the user to fill in through Codex (`mcpServer/elicitation/request`), asked as the questions
// every session asks (AskUserQuestion): a choice for each field that has choices, the user's own words for the rest.
// The answers, keyed by the question's text as the clients give them, are read back into the form's content.

type Field = {
  name: string;
  question: string;
  required: boolean;
  kind: 'boolean' | 'number' | 'integer' | 'string' | 'choice' | 'choices';
  options: { label: string; value: unknown; description?: string }[];
};
export type ElicitationQuestions = {
  questions: {
    question: string;
    header: string;
    multiSelect: boolean;
    options: { label: string; description: string }[];
  }[];
  // The form's content from the answers, or why it cannot be.
  content: (answers: Record<string, string>) => Record<string, unknown>;
};

const YES = 'Yes';
const NO = 'No';
// An answer that leaves a field that is not required empty.
export const EMPTY = '(leave empty)';
const DONE = 'Done';

const text = (value: unknown) => (typeof value === 'string' ? value : '');

function choicesOf(schema: Record<string, any>): Field['options'] | undefined {
  const titled = Array.isArray(schema.oneOf)
    ? schema.oneOf
    : Array.isArray(schema.anyOf)
      ? schema.anyOf
      : undefined;
  if (titled?.every((option: any) => option && 'const' in option))
    return titled.map((option: any) => ({
      label: text(option.title) || String(option.const),
      value: option.const,
    }));
  if (Array.isArray(schema.enum))
    return schema.enum.map((value: unknown, index: number) => ({
      label: text(schema.enumNames?.[index]) || String(value),
      value,
    }));
  return undefined;
}

function fieldOf(name: string, schema: Record<string, any>, required: boolean): Field {
  const title = text(schema.title) || name;
  const description = text(schema.description);
  const question = description ? `${title}: ${description}` : title;
  const base = { name, question, required };
  if (schema.type === 'boolean')
    return {
      ...base,
      kind: 'boolean',
      options: [
        { label: YES, value: true },
        { label: NO, value: false },
      ],
    };
  if (schema.type === 'array') {
    const options = choicesOf(schema.items ?? {}) ?? [];
    return { ...base, kind: 'choices', options };
  }
  const options = choicesOf(schema);
  if (options) return { ...base, kind: 'choice', options };
  if (schema.type === 'number' || schema.type === 'integer')
    return { ...base, kind: schema.type, options: [] };
  return { ...base, kind: 'string', options: [] };
}

function valueOf(field: Field, answer: string): unknown {
  if (field.kind === 'choices') {
    const picked = answer.split(', ').filter(Boolean);
    return picked.map(
      (label) => field.options.find((option) => option.label === label)?.value ?? label,
    );
  }
  const option = field.options.find((item) => item.label === answer);
  if (option) return option.value;
  if (field.kind === 'boolean') {
    if (/^(y|yes|true|1)$/i.test(answer.trim())) return true;
    if (/^(n|no|false|0)$/i.test(answer.trim())) return false;
    throw new Error(`“${answer}” is not yes or no`);
  }
  if (field.kind === 'number' || field.kind === 'integer') {
    const number = Number(answer.trim());
    if (!Number.isFinite(number) || (field.kind === 'integer' && !Number.isInteger(number)))
      throw new Error(`“${answer}” is not a number`);
    return number;
  }
  return answer;
}

// Codex's own asking before it calls an MCP tool, made as a form with no fields: an approval, which YOLO gives.
export const toolCallApproval = (params: Record<string, any>) =>
  params?._meta?.codex_approval_kind === 'mcp_tool_call';

export function elicitationQuestions(
  params: Record<string, any>,
): ElicitationQuestions | undefined {
  const server = text(params.serverName).slice(0, 12) || 'MCP';
  const message = text(params.message);
  if (params.mode === 'url') {
    const question = [message, text(params.url)].filter(Boolean).join('\n');
    return {
      questions: [
        {
          question,
          header: server,
          multiSelect: false,
          options: [
            { label: DONE, description: 'Opened the link and finished there' },
            { label: NO, description: 'Decline' },
          ],
        },
      ],
      content: (answers) => {
        if (answers[question] !== DONE) throw new Error('declined');
        return {};
      },
    };
  }
  const schema = params.requestedSchema;
  if (!schema || typeof schema !== 'object' || typeof schema.properties !== 'object')
    return undefined;
  const required = new Set<string>(Array.isArray(schema.required) ? schema.required : []);
  const fields = Object.entries(schema.properties as Record<string, Record<string, any>>).map(
    ([name, field]) => fieldOf(name, field ?? {}, required.has(name)),
  );
  if (!fields.length) {
    // A form with nothing to fill in only asks to go ahead.
    const question = message || server;
    return {
      questions: [
        {
          question,
          header: server,
          multiSelect: false,
          options: [
            { label: YES, description: '' },
            { label: NO, description: '' },
          ],
        },
      ],
      content: (answers) => {
        if (answers[question] !== YES) throw new Error('declined');
        return {};
      },
    };
  }
  // The message leads the first question; each question's text is its key, so none is the same as another.
  const seen = new Set<string>();
  const asked = fields.map((field, index) => {
    let question = index === 0 && message ? `${message}\n${field.question}` : field.question;
    if (seen.has(question)) question = `${question} (${field.name})`;
    seen.add(question);
    return { field, question };
  });
  return {
    questions: asked.map(({ field, question }) => ({
      question,
      header: server,
      multiSelect: field.kind === 'choices',
      options: [
        ...field.options.map((option) => ({
          label: option.label,
          description: option.description ?? '',
        })),
        ...(field.required ? [] : [{ label: EMPTY, description: '' }]),
      ],
    })),
    content: (answers) =>
      Object.fromEntries(
        asked.flatMap(({ field, question }) => {
          const answer = answers[question] ?? '';
          if (!answer || answer === EMPTY) {
            if (field.required) throw new Error(`${field.name} is required`);
            return [];
          }
          return [[field.name, valueOf(field, answer)]];
        }),
      ),
  };
}
