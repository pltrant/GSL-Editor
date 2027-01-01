import { parse } from "csv-parse/sync";

import { EditorClientInterface } from "./editorClient";

interface ResourceEntry {
    type: string;
    id: string;
    /** FROZEN or LOCKED; deploys are blocked by either */
    status: string;
    gm: string;
    access: number;
}

export type ResourceEntryMap = {
    [type: string]: {
        [id: string]: ResourceEntry;
    };
};

const COLUMNS = ["type", "id", "status", "gm", "access"];
/** Both reads together, so a second one fits the callers' timeouts */
const TIMEOUT_MILLIS = 15_000;
/**
 * A whole row and nothing else. The types are those `/FREEZE` accepts, and a
 * script's id must be a number, so that a row with a message inside its type
 * or id is not taken for another resource.
 */
const rx_row =
    /^(?:(?:script|verb_script),-?\d+|(?:verb|segment|table|mystery|suite),[^,"\s]+),(?:FROZEN|LOCKED),"[^"]*",\d+$/;

/**
 * Reads the list once. Game messages can arrive inside it, so lines that are
 * not rows are logged and skipped. Returns nothing unless the rows left match
 * the count in the closing line, which leaves out `verb_script` rows, and
 * every verb has its script.
 */
async function readFreezeList(
    client: EditorClientInterface,
    timeoutMillis: number,
    log: (message: string) => void,
): Promise<ResourceEntry[] | undefined> {
    const lines = await client.executeCommand("/freeze list csv", {
        captureStart: /CSV dump of frozen resources/,
        captureEnd: /\d+ frozen resource\(s\)\./,
        includeEndLine: true,
        timeoutMillis,
    });
    // Example Data:
    // type,id,status,gm,access
    // script,17323,FROZEN,"W_GS4-XXX",4
    // verb,age,FROZEN,"W_GS4-XXX",4
    // verb_script,13693,FROZEN,"W_GS4-XXX",4    <----- appended for verbs
    // segment,501,FROZEN,"W_GS4-XXX",4
    //
    // 3 frozen resource(s).
    const closing = lines.pop();
    const rows = lines.filter((line) => {
        if (rx_row.test(line)) return true;
        if (line && line !== COLUMNS.join(",")) {
            log(`Skipped a line in the /FREEZE list: ${JSON.stringify(line)}`);
        }
        return false;
    });
    const entries: ResourceEntry[] = parse(rows.join("\n"), {
        columns: COLUMNS,
    });
    const count = entries.filter(({ type }) => type !== "verb_script").length;
    const verbsPaired = entries.every(
        ({ type }, i) =>
            type !== "verb" || entries[i + 1]?.type === "verb_script",
    );
    if (verbsPaired && closing === `${count} frozen resource(s).`) {
        return entries;
    }
    log(
        `The /FREEZE list is incomplete: read ${count} resources` +
            (verbsPaired ? "" : ", one a verb without its script") +
            `, closing line ${JSON.stringify(closing)}`,
    );
    return undefined;
}

/**
 * Reads the `/FREEZE` list, with verbs converted to their scripts. An
 * incomplete list is read once more if there is time left, then rejected,
 * since a missing row could be a frozen script.
 */
export async function fetchFrozenResources(
    client: EditorClientInterface,
    log: (message: string) => void = console.error,
): Promise<ResourceEntryMap> {
    const deadline = performance.now() + TIMEOUT_MILLIS;
    let entries = await readFreezeList(client, TIMEOUT_MILLIS, log);
    // A read's own time stands still while its character waits to log in
    // again, so the first read can leave none for a second.
    const millisLeft = deadline - performance.now();
    if (!entries && millisLeft > 0) {
        entries = await readFreezeList(client, millisLeft, log);
    }
    if (!entries) {
        throw new Error("The /FREEZE list did not match its closing line.");
    }
    const result: ResourceEntryMap = {};

    for (let i = 0; i < entries.length; i++) {
        // Convert verbs to scripts
        let entry = entries[i];
        if (entry.type === "verb") {
            entry = {
                ...entry,
                type: "script",
                id: entries[i + 1].id,
            };
            i++;
        }
        if (!Number(entry.id)) {
            // Skip data integrity issues, e.g.
            // verb,curtsey,FROZEN,"W_GS4-XXX",5
            // verb_script,0,FROZEN,"W_GS4-XXXX",5
            continue;
        }

        // Add to result
        result[entry.type] = result[entry.type] || {};
        result[entry.type][entry.id] = entry;
    }

    return result;
}
