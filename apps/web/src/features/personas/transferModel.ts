import { defaultPersonaQuery, personaPageSize, readPersona, type PersonaDraft } from '@kuroko/contracts/personas';
import { createFileTransfer } from '../../platform/fileTransfer';
import { newLocalId } from '../../shared/browser/id';
import { downloadTransferFile, importItems, readTransferFile, transferItemLabel } from '../../shared/browser/transferFile';
import { ApiError } from '../../shared/http/api';
import { createPersona, requestPersona, requestPersonas } from './requests';

function portablePersona({ name, description, avatar, variables }: PersonaDraft): PersonaDraft {
  return { name, description, avatar, variables };
}

export const personaTransfer = createFileTransfer({
  async importFile(session, file) {
    const entries = await readTransferFile(file, 'personas');
    const report = await importItems(entries, session.signal, transferItemLabel, async (entry) => {
      const result = readPersona(entry);
      if ('field' in result) throw new ApiError(400, 'persona_invalid', result.field);
      await createPersona(session, { ...result.draft, id: newLocalId() });
    });
    return { report, data: undefined };
  },
  async exportFile(session, { id }) {
    if (id) {
      const persona = await requestPersona(session, id);
      session.signal.throwIfAborted();
      downloadTransferFile('personas', [portablePersona(persona)], persona.name);
      return;
    }
    const personas = new Map<string, PersonaDraft>();
    for (let offset = 0; ; offset += personaPageSize) {
      const page = await requestPersonas(session, { ...defaultPersonaQuery, sort: 'created', offset });
      if (offset !== page.offset) break;
      for (const { id } of page.items) {
        if (!personas.has(id)) personas.set(id, portablePersona(await requestPersona(session, id)));
      }
      if (offset + page.items.length >= page.total || !page.items.length) break;
    }
    session.signal.throwIfAborted();
    downloadTransferFile('personas', [...personas.values()]);
  },
});
