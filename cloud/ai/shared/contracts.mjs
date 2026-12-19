
/** Safe public error: provider bodies, prompts, and credentials are not retained. */
export class AIRuntimeError extends Error {
    code;
    constructor(code) {
        super(code);
        this.name = "AIRuntimeError";
        this.code = code;
    }
}
