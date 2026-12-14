import type { english } from '../en.ts';
import admin from '../zh-TW/admin.json' with { type: 'json' };
import catalog from '../zh-TW/catalog.json' with { type: 'json' };
import common from '../zh-TW/common.json' with { type: 'json' };
import contracts from '../zh-TW/contracts.json' with { type: 'json' };
import danmaku from '../zh-TW/danmaku.json' with { type: 'json' };
import diagnostics from '../zh-TW/diagnostics.json' with { type: 'json' };
import errors from '../zh-TW/errors.json' with { type: 'json' };
import extensions from '../zh-TW/extensions.json' with { type: 'json' };
import fields from '../zh-TW/fields.json' with { type: 'json' };
import home from '../zh-TW/home.json' with { type: 'json' };
import library from '../zh-TW/library.json' with { type: 'json' };
import player from '../zh-TW/player.json' with { type: 'json' };
import reader from '../zh-TW/reader.json' with { type: 'json' };
import transfer from '../zh-TW/transfer.json' with { type: 'json' };
import vr from '../zh-TW/vr.json' with { type: 'json' };
import workspace from '../zh-TW/workspace.json' with { type: 'json' };

export default { admin, catalog, common, contracts, danmaku, diagnostics, errors, extensions, fields, home, library, player, reader, transfer, vr, workspace } satisfies typeof english;
