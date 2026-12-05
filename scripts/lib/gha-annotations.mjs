/**
 * Escaping for text that reaches the GitHub Actions runner (#8702). Dependency-free
 * on purpose: the Scripts Tests job runs without `npm ci`.
 */

// Workflow-command data escaping (GitHub's escapeData). A test name is
// attacker-influenced text; `\n::add-mask::x` must stay inside ONE command.
export const escapeCommandData = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')

// Markdown: backslash-escape every punctuation character that can start a link,
// emphasis, HTML, a table cell, a mention or a list item.
export const escapeMarkdown = (s) => String(s).replace(/[\\`*_{}[\]()<>#+\-.!|~&:@$]/g, '\\$&')
