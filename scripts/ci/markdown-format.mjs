import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import MarkdownIt from 'markdown-it';
import { format, resolveConfig } from 'prettier';

const markdown = new MarkdownIt('commonmark').enable(['table', 'strikethrough']);

function semanticTokens(tokens) {
  const result = [];
  let text = '';
  const flush = () => {
    if (text) result.push(['text', text.replace(/[\t\r\n ]+/gu, ' ')]);
    text = '';
  };
  for (const token of tokens) {
    if (token.type === 'text' || token.type === 'softbreak') {
      text += token.type === 'text' ? token.content : ' ';
      continue;
    }
    flush();
    result.push([
      token.type,
      token.tag,
      token.attrs,
      token.hidden,
      token.info.trim(),
      token.children ? semanticTokens(token.children) : token.content,
    ]);
  }
  flush();
  return result;
}

export function assertMarkdownContent(source, formatted, path) {
  if (source === formatted) return;
  const before = markdown.parse(source, {});
  const after = markdown.parse(formatted, {});
  for (let i = 0; i < Math.max(before.length, after.length); i++) {
    const left = before[i];
    const right = after[i];
    if (
      !left ||
      !right ||
      JSON.stringify(semanticTokens([left])) !== JSON.stringify(semanticTokens([right]))
    ) {
      const line = (left?.map?.[0] ?? right?.map?.[0] ?? 0) + 1;
      throw new Error(
        path +
          ':' +
          line +
          ': Prettier changes Markdown content or structure near ' +
          (left?.type ?? 'end of file'),
      );
    }
  }
}

// A PR can contain both intentional edits and a mechanically rewritten Markdown block.
export async function checkFormattedChanges(original, candidate, options, path) {
  if (original === candidate) return;
  const printed = await format(original, options);
  if (printed === original) return;
  if (printed === candidate) return assertMarkdownContent(original, candidate, path);
  try {
    assertMarkdownContent(original, printed, path);
    return;
  } catch (error) {
    // Check only introduced formatter output. An author can repair the affected block.
    const lines = original.split('\n');
    const candidateBlocks = new Set(candidate.split(/\r?\n\s*\r?\n/u).map((part) => part.trim()));
    for (const token of markdown.parse(original, {})) {
      if (token.level !== 0 || !token.map) continue;
      const block = lines.slice(token.map[0], token.map[1]).join('\n');
      const rewritten = (await format(block, options)).trim();
      if (
        rewritten !== block.trim() &&
        printed.includes(rewritten) &&
        (candidateBlocks.has(rewritten) || candidate.includes('\n' + rewritten + '\n'))
      ) {
        assertMarkdownContent(block, rewritten, path + ' (base line ' + (token.map[0] + 1) + ')');
      }
    }
  }
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
}

async function main() {
  const paths = git(['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', '*.md'])
    .split('\0')
    .filter(Boolean);
  const base = process.env.OPENSLACK_FORMAT_BASE;
  const head = process.env.OPENSLACK_FORMAT_HEAD;
  if (base && (!/^[0-9a-f]{40}$/u.test(base) || !/^[0-9a-f]{40}$/u.test(head ?? ''))) {
    throw new Error('Expected full base and head commit IDs for Markdown review');
  }
  const ancestor = base ? git(['merge-base', base, head]).trim() : undefined;
  const changed = ancestor
    ? new Set(
        git(['diff', '--diff-filter=M', '--name-only', '-z', ancestor, head, '--', '*.md']).split(
          '\0',
        ),
      )
    : new Set();
  for (const path of paths) {
    if (!existsSync(path)) continue;
    const source = readFileSync(path, 'utf8');
    const options = { ...(await resolveConfig(path, { editorconfig: true })), filepath: path };
    const formatted = await format(source, options);
    assertMarkdownContent(source, formatted, path);
    if (changed.has(path)) {
      const original = git(['show', ancestor + ':' + path]);
      const candidate = git(['show', head + ':' + path]);
      await checkFormattedChanges(original, candidate, options, path);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
