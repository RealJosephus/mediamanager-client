import type { english } from '../en.ts';
import admin from '../zh-HK/admin.json' with { type: 'json' };
import catalog from '../zh-HK/catalog.json' with { type: 'json' };
import common from '../zh-HK/common.json' with { type: 'json' };
import contracts from '../zh-HK/contracts.json' with { type: 'json' };
import danmaku from '../zh-HK/danmaku.json' with { type: 'json' };
import diagnostics from '../zh-HK/diagnostics.json' with { type: 'json' };
import errors from '../zh-HK/errors.json' with { type: 'json' };
import extensions from '../zh-HK/extensions.json' with { type: 'json' };
import fields from '../zh-HK/fields.json' with { type: 'json' };
import home from '../zh-HK/home.json' with { type: 'json' };
import library from '../zh-HK/library.json' with { type: 'json' };
import player from '../zh-HK/player.json' with { type: 'json' };
import reader from '../zh-HK/reader.json' with { type: 'json' };
import transfer from '../zh-HK/transfer.json' with { type: 'json' };
import vr from '../zh-HK/vr.json' with { type: 'json' };
import workspace from '../zh-HK/workspace.json' with { type: 'json' };

export default { admin, catalog, common, contracts, danmaku, diagnostics, errors, extensions, fields, home, library, player, reader, transfer, vr, workspace } satisfies typeof english;
