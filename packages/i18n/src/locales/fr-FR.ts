import type { english } from '../en.ts';
import admin from '../fr-FR/admin.json' with { type: 'json' };
import catalog from '../fr-FR/catalog.json' with { type: 'json' };
import common from '../fr-FR/common.json' with { type: 'json' };
import contracts from '../fr-FR/contracts.json' with { type: 'json' };
import danmaku from '../fr-FR/danmaku.json' with { type: 'json' };
import diagnostics from '../fr-FR/diagnostics.json' with { type: 'json' };
import errors from '../fr-FR/errors.json' with { type: 'json' };
import extensions from '../fr-FR/extensions.json' with { type: 'json' };
import fields from '../fr-FR/fields.json' with { type: 'json' };
import home from '../fr-FR/home.json' with { type: 'json' };
import library from '../fr-FR/library.json' with { type: 'json' };
import player from '../fr-FR/player.json' with { type: 'json' };
import reader from '../fr-FR/reader.json' with { type: 'json' };
import transfer from '../fr-FR/transfer.json' with { type: 'json' };
import vr from '../fr-FR/vr.json' with { type: 'json' };
import workspace from '../fr-FR/workspace.json' with { type: 'json' };

export default { admin, catalog, common, contracts, danmaku, diagnostics, errors, extensions, fields, home, library, player, reader, transfer, vr, workspace } satisfies typeof english;
