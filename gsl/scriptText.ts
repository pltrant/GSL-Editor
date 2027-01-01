import { MAX_LINE_LENGTH } from "./const";

/** The server's editor stops taking text one line short of its limit */
const MAX_SCRIPT_LINES = 39_998;
/** A file can have a problem on every line; the caller doesn't need them all */
const MAX_PROBLEMS_SHOWN = 20;

export const scriptLines = (text: string) =>
    text.replace(/\n$/, "").split("\n");

/**
 * Finds what the editor would not take as sent. A blank line ends the upload
 * and the lines after it run as editor commands, `~` counts as blank, a full
 * buffer does the same, and longer lines are split. A line of only spaces is
 * script text.
 */
export function textProblems(text: string): string[] {
    const lines = scriptLines(text);
    const problems: string[] = [];
    if (lines.length > MAX_SCRIPT_LINES) {
        problems.push(`${lines.length} lines, limit ${MAX_SCRIPT_LINES}`);
    }
    lines.forEach((line, index) => {
        const report = (reason: string) =>
            problems.push(`line ${index + 1}: ${reason}`);
        if (!line) report("blank line");
        if (line.startsWith("~")) report("starts with ~");
        if (line.length > MAX_LINE_LENGTH) {
            report(`${line.length} characters, limit ${MAX_LINE_LENGTH}`);
        }
        const badCharacter = line.match(/[^\t\x20-\x7e]/);
        if (badCharacter) {
            const code = badCharacter[0].codePointAt(0)!;
            const hex = code.toString(16).toUpperCase().padStart(4, "0");
            report(
                `character U+${hex} at column ${badCharacter.index! + 1} is not printable ASCII or tab`,
            );
        }
    });
    return problems;
}

/** The first problems for an error message, and how many more there are */
export function listProblems(problems: string[]): string {
    const shown = problems.slice(0, MAX_PROBLEMS_SHOWN).join("; ");
    const hidden = problems.length - MAX_PROBLEMS_SHOWN;
    return hidden > 0 ? `${shown}; ${hidden} more` : shown;
}
