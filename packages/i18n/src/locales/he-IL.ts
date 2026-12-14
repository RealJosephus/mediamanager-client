import type { english } from '../en.ts';
import admin from '../he-IL/admin.json' with { type: 'json' };
import catalog from '../he-IL/catalog.json' with { type: 'json' };
import common from '../he-IL/common.json' with { type: 'json' };
import contracts from '../he-IL/contracts.json' with { type: 'json' };
import danmaku from '../he-IL/danmaku.json' with { type: 'json' };
import diagnostics from '../he-IL/diagnostics.json' with { type: 'json' };
import errors from '../he-IL/errors.json' with { type: 'json' };
import extensions from '../he-IL/extensions.json' with { type: 'json' };
import fields from '../he-IL/fields.json' with { type: 'json' };
import home from '../he-IL/home.json' with { type: 'json' };
import library from '../he-IL/library.json' with { type: 'json' };
import player from '../he-IL/player.json' with { type: 'json' };
import reader from '../he-IL/reader.json' with { type: 'json' };
import transfer from '../he-IL/transfer.json' with { type: 'json' };
import vr from '../he-IL/vr.json' with { type: 'json' };
import workspace from '../he-IL/workspace.json' with { type: 'json' };

export default { admin, catalog, common, contracts, danmaku, diagnostics, errors, extensions, fields, home, library, player, reader, transfer, vr, workspace } satisfies typeof english;
