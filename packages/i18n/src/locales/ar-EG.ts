import type { english } from '../en.ts';
import admin from '../ar-EG/admin.json' with { type: 'json' };
import catalog from '../ar-EG/catalog.json' with { type: 'json' };
import common from '../ar-EG/common.json' with { type: 'json' };
import contracts from '../ar-EG/contracts.json' with { type: 'json' };
import danmaku from '../ar-EG/danmaku.json' with { type: 'json' };
import diagnostics from '../ar-EG/diagnostics.json' with { type: 'json' };
import errors from '../ar-EG/errors.json' with { type: 'json' };
import extensions from '../ar-EG/extensions.json' with { type: 'json' };
import fields from '../ar-EG/fields.json' with { type: 'json' };
import home from '../ar-EG/home.json' with { type: 'json' };
import library from '../ar-EG/library.json' with { type: 'json' };
import player from '../ar-EG/player.json' with { type: 'json' };
import reader from '../ar-EG/reader.json' with { type: 'json' };
import transfer from '../ar-EG/transfer.json' with { type: 'json' };
import vr from '../ar-EG/vr.json' with { type: 'json' };
import workspace from '../ar-EG/workspace.json' with { type: 'json' };

export default { admin, catalog, common, contracts, danmaku, diagnostics, errors, extensions, fields, home, library, player, reader, transfer, vr, workspace } satisfies typeof english;
