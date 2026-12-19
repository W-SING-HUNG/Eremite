
export const RESERVED_READ_ONLY_AI_TOOL_NAMES = [
    "search_content",
    "get_content",
    "get_project",
    "list_project_actions",
];
export const AI_DRAFT_WRITE_TOOL_NAME = "create_action_draft";
export const AI_UPDATE_PROPOSAL_TOOL_NAME = 'propose_action_update';
export const AI_TOOL_RUN_PROPOSAL_NAME = 'propose_tool_run';
/** Safe, provider-neutral classification. Never include raw validation or storage errors. */
export class AIToolExecutionError extends Error {
    code;
    diagnosticCode;
    constructor(code, diagnosticCode) {
        super(code);
        this.code = code;
        this.diagnosticCode = diagnosticCode;
        this.name = 'AIToolExecutionError';
    }
}
export function defineAITool(definition) {
    const name = definition.name.normalize("NFKC").trim();
    const description = definition.description.trim();
    if (!/^[a-z][a-z0-9_]{0,63}$/u.test(name))
        throw new Error("ai_tool_name_invalid");
    if (!description)
        throw new Error("ai_tool_description_missing");
    return Object.freeze({ ...definition, name, description });
}
