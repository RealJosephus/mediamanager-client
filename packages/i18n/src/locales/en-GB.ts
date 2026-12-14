import type { english } from '../en.ts';
import admin from '../en-GB/admin.json' with { type: 'json' };
import catalog from '../en-GB/catalog.json' with { type: 'json' };
import common from '../en-GB/common.json' with { type: 'json' };
import contracts from '../en-GB/contracts.json' with { type: 'json' };
import danmaku from '../en-GB/danmaku.json' with { type: 'json' };
import diagnostics from '../en-GB/diagnostics.json' with { type: 'json' };
import errors from '../en-GB/errors.json' with { type: 'json' };
import extensions from '../en-GB/extensions.json' with { type: 'json' };
import fields from '../en-GB/fields.json' with { type: 'json' };
import home from '../en-GB/home.json' with { type: 'json' };
import library from '../en-GB/library.json' with { type: 'json' };
import player from '../en-GB/player.json' with { type: 'json' };
import reader from '../en-GB/reader.json' with { type: 'json' };
import transfer from '../en-GB/transfer.json' with { type: 'json' };
import vr from '../en-GB/vr.json' with { type: 'json' };
import workspace from '../en-GB/workspace.json' with { type: 'json' };

export default { admin, catalog, common, contracts, danmaku, diagnostics, errors, extensions, fields, home, library, player, reader, transfer, vr, workspace } satisfies typeof english;
