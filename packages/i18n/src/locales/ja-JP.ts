import type { english } from '../en.ts';
import admin from '../ja-JP/admin.json' with { type: 'json' };
import catalog from '../ja-JP/catalog.json' with { type: 'json' };
import common from '../ja-JP/common.json' with { type: 'json' };
import contracts from '../ja-JP/contracts.json' with { type: 'json' };
import danmaku from '../ja-JP/danmaku.json' with { type: 'json' };
import diagnostics from '../ja-JP/diagnostics.json' with { type: 'json' };
import errors from '../ja-JP/errors.json' with { type: 'json' };
import extensions from '../ja-JP/extensions.json' with { type: 'json' };
import fields from '../ja-JP/fields.json' with { type: 'json' };
import home from '../ja-JP/home.json' with { type: 'json' };
import library from '../ja-JP/library.json' with { type: 'json' };
import player from '../ja-JP/player.json' with { type: 'json' };
import reader from '../ja-JP/reader.json' with { type: 'json' };
import transfer from '../ja-JP/transfer.json' with { type: 'json' };
import vr from '../ja-JP/vr.json' with { type: 'json' };
import workspace from '../ja-JP/workspace.json' with { type: 'json' };

export default { admin, catalog, common, contracts, danmaku, diagnostics, errors, extensions, fields, home, library, player, reader, transfer, vr, workspace } satisfies typeof english;
