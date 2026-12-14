import type { english } from '../en.ts';
import admin from '../ko-KR/admin.json' with { type: 'json' };
import catalog from '../ko-KR/catalog.json' with { type: 'json' };
import common from '../ko-KR/common.json' with { type: 'json' };
import contracts from '../ko-KR/contracts.json' with { type: 'json' };
import danmaku from '../ko-KR/danmaku.json' with { type: 'json' };
import diagnostics from '../ko-KR/diagnostics.json' with { type: 'json' };
import errors from '../ko-KR/errors.json' with { type: 'json' };
import extensions from '../ko-KR/extensions.json' with { type: 'json' };
import fields from '../ko-KR/fields.json' with { type: 'json' };
import home from '../ko-KR/home.json' with { type: 'json' };
import library from '../ko-KR/library.json' with { type: 'json' };
import player from '../ko-KR/player.json' with { type: 'json' };
import reader from '../ko-KR/reader.json' with { type: 'json' };
import transfer from '../ko-KR/transfer.json' with { type: 'json' };
import vr from '../ko-KR/vr.json' with { type: 'json' };
import workspace from '../ko-KR/workspace.json' with { type: 'json' };

export default { admin, catalog, common, contracts, danmaku, diagnostics, errors, extensions, fields, home, library, player, reader, transfer, vr, workspace } satisfies typeof english;
