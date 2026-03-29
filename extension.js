const vscode = require("vscode");

const DEFAULT_OPACITY = 0.45;
const DEFAULT_PREVIEW_MAX_CHARS = 80;
const ENTER_HINT = "<enter>";

function normalizeText(text) {
    return text.replace(/\r\n/g, "\n");
}

function clampOpacity(value) {
    const numeric = Number(value);

    if (!Number.isFinite(numeric)) {
        return DEFAULT_OPACITY;
    }

    return Math.min(1, Math.max(0, numeric));
}

function getSettings() {
    const configuration = vscode.workspace.getConfiguration("tracecode");
    const previewMaxChars = Number(configuration.get("previewMaxChars", DEFAULT_PREVIEW_MAX_CHARS));

    return {
        ghostTextOpacity: clampOpacity(configuration.get("ghostTextOpacity", DEFAULT_OPACITY)),
        previewMaxChars: Number.isFinite(previewMaxChars) && previewMaxChars > 10
            ? Math.floor(previewMaxChars)
            : DEFAULT_PREVIEW_MAX_CHARS
    };
}

function createGhostDecorationType(settings) {
    return vscode.window.createTextEditorDecorationType({
        rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
        after: {
            color: `rgba(128, 128, 128, ${settings.ghostTextOpacity})`,
            fontStyle: "italic",
            margin: "0 0 0 0"
        }
    });
}

function truncatePreview(text, maxChars) {
    if (text.length <= maxChars) {
        return text;
    }

    return `${text.slice(0, Math.max(0, maxChars - 3))}...`;
}

function buildPreviewText(text, maxChars) {
    const newlineIndex = text.indexOf("\n");

    if (newlineIndex === -1) {
        return truncatePreview(text, maxChars);
    }

    // Decorations only render one inline segment, so multiline snippets
    // show the current line plus a hint that Enter is next.
    const firstLine = text.slice(0, newlineIndex);

    if (firstLine.length === 0) {
        return ENTER_HINT;
    }

    const remainingLineCount = text.split("\n").length - 1;
    return `${truncatePreview(firstLine, maxChars)} ${ENTER_HINT} +${remainingLineCount} more line${remainingLineCount === 1 ? "" : "s"}`;
}




function advancePosition(position, typedText) {
    const segments = normalizeText(typedText).split("\n");

    if (segments.length === 1) {
        return position.translate(0, segments[0].length);
    }

    return new vscode.Position(
        position.line + segments.length - 1,
        segments[segments.length - 1].length
    );
}

function getSelectedText(editor) {
    const fragments = editor.selections
        .map((selection) => editor.document.getText(selection))
        .filter(Boolean);

    if (fragments.length === 0) {
        return "";
    }

    return normalizeText(fragments.join("\n"));
}




class GhostTextSession {
    constructor() {
        this.editor = null;
        this.cursor = null;
        this.remainingText = "";
    }

    isActive() {
        return Boolean(this.editor && this.cursor && this.remainingText);
    }

    start(editor, text) {
        this.editor = editor;
        this.cursor = editor.selection.active;
        this.remainingText = normalizeText(text);
    }

    stop(decorationType) {
        if (this.editor && decorationType) {
            this.editor.setDecorations(decorationType, []);
        }

        this.editor = null;
        this.cursor = null;
        this.remainingText = "";
    }

    matchesDocument(document) {
        return this.isActive() && this.editor.document === document;
    }

    matchesEditor(editor) {
        return this.isActive() && this.editor === editor;
    }

    updateCursor(position) {
        if (!this.isActive()) {
            return;
        }

        this.cursor = position;
    }

    tryAdvance(change) {
        if (!this.isActive()) {
            return false;
        }

        const typedText = normalizeText(change.text);

        if (!typedText) {
            return false;
        }

        if (!change.range.start.isEqual(this.cursor)) {
            return false;
        }

        if (!this.remainingText.startsWith(typedText)) {
            return false;
        }

        this.remainingText = this.remainingText.slice(typedText.length);
        this.cursor = advancePosition(change.range.start, typedText);

        return true;
    }

    render(decorationType, previewMaxChars) {
        if (!this.editor || !decorationType) {
            return;
        }

        if (!this.remainingText) {
            this.stop(decorationType);
            return;
        }

        const decoration = {
            range: new vscode.Range(this.cursor, this.cursor),
            renderOptions: {
                after: {
                    contentText: buildPreviewText(this.remainingText, previewMaxChars)
                }
            }
        };

        this.editor.setDecorations(decorationType, [decoration]);
    }
}

class TraceCodeController {
    constructor(context) {
        this.context = context;
        this.queue = [];
        this.settings = getSettings();
        this.decorationType = createGhostDecorationType(this.settings);
        this.session = new GhostTextSession();
    }

    register() {
        this.context.subscriptions.push(
            this.decorationType,
            // VS Code does not expose a raw copy event, so queue capture is explicit.
            vscode.commands.registerCommand("tracecode.copyToQueue", () => this.copyToQueue()),
            vscode.commands.registerCommand("tracecode.pasteNext", () => this.pasteNext()),
            vscode.commands.registerCommand("tracecode.clearQueue", () => this.clearQueue()),
            vscode.workspace.onDidChangeTextDocument((event) => this.handleDocumentChange(event)),
            vscode.window.onDidChangeTextEditorSelection((event) => this.handleSelectionChange(event)),
            vscode.workspace.onDidChangeConfiguration((event) => this.handleConfigurationChange(event))
        );
    }

    async copyToQueue() {
        const editor = vscode.window.activeTextEditor;

        if (!editor) {
            return;
        }

        const selectedText = getSelectedText(editor);

        if (!selectedText) {
            vscode.window.showWarningMessage("TraceCode: select text before queueing it.");
            return;
        }

        this.queue.push(selectedText);
        await vscode.env.clipboard.writeText(selectedText);
        vscode.window.showInformationMessage(`TraceCode: added snippet to queue and clipboard. Queue size: ${this.queue.length}.`);
    }

    async pasteNext() {
        const editor = vscode.window.activeTextEditor;

        if (!editor) {
            return;
        }

        if (this.queue.length === 0) {
            vscode.window.showWarningMessage("TraceCode: the queue is empty.");
            return;
        }

        this.session.stop(this.decorationType);
        const nextText = this.queue.shift();
        this.session.start(editor, nextText);
        this.session.render(this.decorationType, this.settings.previewMaxChars);
        await vscode.env.clipboard.writeText(nextText);
    }

    clearQueue() {
        this.queue = [];
        this.session.stop(this.decorationType);
        vscode.window.showInformationMessage("TraceCode: cleared the queue.");
    }

    handleDocumentChange(event) {
        if (!this.session.matchesDocument(event.document)) {
            return;
        }

        for (const change of event.contentChanges) {
            this.session.tryAdvance(change);
        }

        if (!this.session.isActive()) {
            this.session.stop(this.decorationType);
            return;
        }

        if (this.session.editor) {
            this.session.updateCursor(this.session.editor.selection.active);
        }

        this.session.render(this.decorationType, this.settings.previewMaxChars);
    }

    handleSelectionChange(event) {
        if (!this.session.matchesEditor(event.textEditor)) {
            return;
        }

        this.session.updateCursor(event.selections[0].active);
        this.session.render(this.decorationType, this.settings.previewMaxChars);
    }

    handleConfigurationChange(event) {
        if (!event.affectsConfiguration("tracecode")) {
            return;
        }

        const previousDecorationType = this.decorationType;

        this.settings = getSettings();
        this.decorationType = createGhostDecorationType(this.settings);
        this.context.subscriptions.push(this.decorationType);
        previousDecorationType.dispose();

        if (this.session.isActive()) {
            this.session.render(this.decorationType, this.settings.previewMaxChars);
        }
    }
}

let controller = null;

function activate(context) {
    controller = new TraceCodeController(context);
    controller.register();
}

function deactivate() {
    if (controller) {
        controller.session.stop(controller.decorationType);
        controller = null;
    }
}

module.exports = {
    activate,
    deactivate
};
