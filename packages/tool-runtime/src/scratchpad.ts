import { readScratchpadText, scratchpadToolId } from '@kuroko/contracts/tools';

export function savedScratchpadNotes(calls: readonly unknown[]) {
  return calls.flatMap((call) => {
    if (!call || typeof call !== 'object' || !('name' in call) || call.name !== scratchpadToolId ||
      ('isError' in call && call.isError) || !('arguments' in call)) return [];
    const args = call.arguments;
    const text = args && typeof args === 'object' && 'text' in args ? readScratchpadText(args.text) : undefined;
    return text === undefined ? [] : [text];
  });
}

export function scratchpadContext(notes: readonly string[] | undefined) {
  if (!notes?.length) return '';
  return `Working notes from an earlier step (use as context and keep out of the visible answer):\n${notes.map((note) => JSON.stringify(note)).join('\n')}`;
}
