import type { english } from '../en.ts';
import admin from '../de-DE/admin.json' with { type: 'json' };
import catalog from '../de-DE/catalog.json' with { type: 'json' };
import common from '../de-DE/common.json' with { type: 'json' };
import contracts from '../de-DE/contracts.json' with { type: 'json' };
import danmaku from '../de-DE/danmaku.json' with { type: 'json' };
import diagnostics from '../de-DE/diagnostics.json' with { type: 'json' };
import errors from '../de-DE/errors.json' with { type: 'json' };
import extensions from '../de-DE/extensions.json' with { type: 'json' };
import fields from '../de-DE/fields.json' with { type: 'json' };
import home from '../de-DE/home.json' with { type: 'json' };
import library from '../de-DE/library.json' with { type: 'json' };
import player from '../de-DE/player.json' with { type: 'json' };
import reader from '../de-DE/reader.json' with { type: 'json' };
import transfer from '../de-DE/transfer.json' with { type: 'json' };
import vr from '../de-DE/vr.json' with { type: 'json' };
import workspace from '../de-DE/workspace.json' with { type: 'json' };

export default { admin, catalog, common, contracts, danmaku, diagnostics, errors, extensions, fields, home, library, player, reader, transfer, vr, workspace } satisfies typeof english;
