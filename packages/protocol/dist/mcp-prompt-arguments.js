/** Keep only names and required flags, matching the invocation parser's declarations. */
export function normalizeMcpPromptArguments(raw) {
    const byName = new Map();
    for (const arg of Array.isArray(raw) ? raw : []) {
        if (typeof arg?.name !== 'string' || !arg.name.trim())
            continue;
        const existing = byName.get(arg.name);
        if (existing) {
            if (arg.required === true)
                existing.required = true;
        }
        else {
            byName.set(arg.name, { name: arg.name, required: arg.required === true });
        }
    }
    return [...byName.values()];
}
// Shared by refusal text and both pickers: 40 characters per name, eight names.
// Control, zero-width and bidi-override characters become `?`, as in refusal text.
function isHiding(code) {
    return code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x00ad || code === 0x061c ||
        code === 0x180e || (code >= 0x200b && code <= 0x200f) || (code >= 0x2028 && code <= 0x202e) ||
        (code >= 0x2060 && code <= 0x2064) || (code >= 0x2066 && code <= 0x206f) ||
        code === 0xfeff || (code >= 0xfff9 && code <= 0xfffb);
}
export function clipMcpPromptName(s, max = 40) {
    const clipped = s.length > max;
    const head = clipped ? s.slice(0, max) : s;
    let out = '';
    for (let i = 0; i < head.length; i += 1)
        out += isHiding(head.charCodeAt(i)) ? '?' : head[i];
    return clipped ? `${out}...` : out;
}
export function listMcpPromptArgumentNames(names, sep, render = (n, _i) => n) {
    const shown = names.slice(0, 8).map((n, i) => render(clipMcpPromptName(n), i)).join(sep);
    return names.length > 8 ? `${shown}${sep}and ${names.length - 8} more` : shown;
}
/** An empty string for old daemons / prompts without declared arguments. */
export function formatMcpPromptArguments(raw) {
    const args = normalizeMcpPromptArguments(raw);
    if (!args.length)
        return '';
    return `Arguments: ${listMcpPromptArgumentNames(args.map((a) => a.name), ', ', (name, i) => `${name}${args[i].required ? ' (required)' : ''}`)}`;
}
