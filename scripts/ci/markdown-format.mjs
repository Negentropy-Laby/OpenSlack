import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import MarkdownIt from 'markdown-it';
import { diffArrays } from 'diff';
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

// Include the enclosing GFM structure so the same text in a paragraph and a
// table cell is distinct. Separate words to align edits inside a paragraph.
function atoms(source) {
  const result = [];
  const parents = [];
  function walk(tokens) {
    for (const token of tokens) {
      if (token.type === 'inline') {
        walk(token.children ?? []);
        continue;
      }
      if (token.nesting < 0) parents.pop();
      const context = parents.join('/');
      if (token.type === 'text' || token.type === 'softbreak') {
        const value = token.type === 'softbreak' ? ' ' : token.content;
        for (const word of value.match(/[\p{L}\p{M}\p{N}_]+|\s+|[^\s]/gu) ?? []) {
          result.push(/^\s+$/u.test(word) ? 'space:' + context : 'value:' + context + ':' + word);
        }
      } else {
        const value = token.content || token.attrs || token.info.trim();
        result.push(
          (value ? 'value:' : 'structure:') +
            JSON.stringify([
              context,
              token.type,
              token.tag,
              token.attrs,
              token.info.trim(),
              token.content,
              token.hidden,
            ]),
        );
        if (token.nesting > 0) parents.push(token.tag);
      }
    }
  }
  walk(markdown.parse(source, {}));
  return result;
}

export async function checkFormattedChanges(original, candidate, options, path) {
  if (original === candidate) return;
  const printed = await format(original, options);
  if (printed === original) return;
  if (printed === candidate) return assertMarkdownContent(original, candidate, path);
  try {
    assertMarkdownContent(original, printed, path);
  } catch (change) {
    const projected = atoms(printed);
    // Align both comparisons to the formatter output. An unrelated paragraph
    // elsewhere must not count as retaining a broken table at this position.
    const retained = new Int32Array(projected.length).fill(-1);
    let index = 0;
    for (const [region, part] of diffArrays(projected, atoms(candidate)).entries()) {
      if (part.added) continue;
      if (!part.removed) retained.fill(region, index, index + part.count);
      index += part.count;
    }
    index = 0;
    for (const part of diffArrays(projected, atoms(original))) {
      if (part.added) {
        // The formatter dropped original content between two retained values.
        if (
          index > 0 &&
          index < projected.length &&
          retained[index] >= 0 &&
          retained[index] === retained[index - 1] &&
          projected[index - 1].startsWith('value:') &&
          projected[index].startsWith('value:')
        )
          throw change;
        continue;
      }
      if (part.removed) {
        for (let i = index; i < index + part.count; i++) {
          if (retained[i] >= 0 && projected[i].startsWith('value:')) throw change;
        }
      }
      index += part.count;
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
