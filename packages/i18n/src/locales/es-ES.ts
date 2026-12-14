import type { english } from '../en.ts';
import admin from '../es-ES/admin.json' with { type: 'json' };
import catalog from '../es-ES/catalog.json' with { type: 'json' };
import common from '../es-ES/common.json' with { type: 'json' };
import contracts from '../es-ES/contracts.json' with { type: 'json' };
import danmaku from '../es-ES/danmaku.json' with { type: 'json' };
import diagnostics from '../es-ES/diagnostics.json' with { type: 'json' };
import errors from '../es-ES/errors.json' with { type: 'json' };
import extensions from '../es-ES/extensions.json' with { type: 'json' };
import fields from '../es-ES/fields.json' with { type: 'json' };
import home from '../es-ES/home.json' with { type: 'json' };
import library from '../es-ES/library.json' with { type: 'json' };
import player from '../es-ES/player.json' with { type: 'json' };
import reader from '../es-ES/reader.json' with { type: 'json' };
import transfer from '../es-ES/transfer.json' with { type: 'json' };
import vr from '../es-ES/vr.json' with { type: 'json' };
import workspace from '../es-ES/workspace.json' with { type: 'json' };

export default { admin, catalog, common, contracts, danmaku, diagnostics, errors, extensions, fields, home, library, player, reader, transfer, vr, workspace } satisfies typeof english;
