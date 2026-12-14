import type { english } from '../en.ts';
import admin from '../zh-CN/admin.json' with { type: 'json' };
import catalog from '../zh-CN/catalog.json' with { type: 'json' };
import common from '../zh-CN/common.json' with { type: 'json' };
import contracts from '../zh-CN/contracts.json' with { type: 'json' };
import danmaku from '../zh-CN/danmaku.json' with { type: 'json' };
import diagnostics from '../zh-CN/diagnostics.json' with { type: 'json' };
import errors from '../zh-CN/errors.json' with { type: 'json' };
import extensions from '../zh-CN/extensions.json' with { type: 'json' };
import fields from '../zh-CN/fields.json' with { type: 'json' };
import home from '../zh-CN/home.json' with { type: 'json' };
import library from '../zh-CN/library.json' with { type: 'json' };
import player from '../zh-CN/player.json' with { type: 'json' };
import reader from '../zh-CN/reader.json' with { type: 'json' };
import transfer from '../zh-CN/transfer.json' with { type: 'json' };
import vr from '../zh-CN/vr.json' with { type: 'json' };
import workspace from '../zh-CN/workspace.json' with { type: 'json' };

export default { admin, catalog, common, contracts, danmaku, diagnostics, errors, extensions, fields, home, library, player, reader, transfer, vr, workspace } satisfies typeof english;
