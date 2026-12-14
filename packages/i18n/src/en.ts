import reader from './en-US/reader.json' with { type: 'json' };
import admin from './en-US/admin.json' with { type: 'json' };
import errors from './en-US/errors.json' with { type: 'json' };
import extensions from './en-US/extensions.json' with { type: 'json' };
import fields from './en-US/fields.json' with { type: 'json' };
import catalog from './en-US/catalog.json' with { type: 'json' };
import common from './en-US/common.json' with { type: 'json' };
import contracts from './en-US/contracts.json' with { type: 'json' };
import diagnostics from './en-US/diagnostics.json' with { type: 'json' };
import danmaku from './en-US/danmaku.json' with { type: 'json' };
import home from './en-US/home.json' with { type: 'json' };
import library from './en-US/library.json' with { type: 'json' };
import player from './en-US/player.json' with { type: 'json' };
import transfer from './en-US/transfer.json' with { type: 'json' };
import vr from './en-US/vr.json' with { type: 'json' };
import workspace from './en-US/workspace.json' with { type: 'json' };

export const english = { common, catalog, contracts, danmaku, diagnostics, home, library, player, transfer, vr, admin, errors, extensions, fields, reader, workspace };
type Namespace = keyof typeof english;
export type MessageKey = { [N in Namespace]: `${N}:${keyof typeof english[N] & string}` }[Namespace];

export const messageFields = {
  'diagnostics:mediaHttp': ["status"],
  'transfer:steps': ['code', 'minutes', 'url'],
  'diagnostics:channels': ['count'],
  'extensions:prompt': ['name'],
  'contracts:readOnly': ['name'],
  'contracts:runTask': ['name'],
  'contracts:stopTask': ['name'],
  'contracts:unavailable': ['count'],
  'contracts:rules': ['path'],
  'contracts:TaskCleanLogsDescription': ['days'],
  'fields:editEntry': ['key'],
  'fields:removeEntry': ['key'],
  'fields:unsupported': ['kind'],
  'fields:minimum': ['value'],
  'fields:maximum': ['value'],
  'fields:increment': ['value'],
  'library:requestSent': ['name'],
  'library:resumeDevice': ['time'],
  'workspace:searchWith': ['engine'],
  'workspace:from': ['origin'],
  'workspace:target': ['method', 'origin'],
  'workspace:matchCount': ['count'],
  'vr:seconds': ['value'],
  'reader:excerpt': ["excerpt"],
  'reader:paperChoice': ["name"],
  'reader:progress': ["percent"],
  'reader:zoom': ["percent"],
  'reader:chapter': ["index"],
  'reader:spread': ["end", "start", "total"],
  'reader:of': ["page", "total"],
  'library:versionUnknown': ["name"],
  'library:endsAt': ["time"],
  'library:remaining': ["time"],
  'library:jumpTo': ["time"],
  'catalog:shown': ["count"],
  'catalog:openIn': ["name"],
  'home:moreActions': ["name"],
  'home:preferredChanged': ["name"],
  'home:connectTo': ["name"],
  'home:fromSource': ["name"],
  'home:syncTracksSaved': ["name"],
  'admin:back': ["name"],
  'admin:plugin': ["origin"],
  'admin:increase': ["name"],
  'admin:decrease': ["name"],
  'danmaku:invalidFileLine': ["number"],
  'danmaku:invalidRule': ["number"],
  'danmaku:loaded': ["count"],
  'danmaku:preview': ["count", "offset"],
  'library:deviceSignInOnline': ["address"],
  'library:deviceSignInQrScan': ["host"],
  'library:episodeCode': ["episode", "season"],
  'library:episodeNumber': ["episode"],
  'library:seasonNumber': ['number'],
  'library:seasonCount': ['count'],
  'library:episodeCount': ['count'],
  'library:episodeRange': ["end", "episode", "season"],
  'library:groupStatus': ["count", "name"],
  'library:groupEpisodes': ["name"],
  'library:groupAdd': ["name"],
  'library:groupJoin': ["name"],
  'library:groupQueueItem': ["number"],
  'library:musicDisc': ["number"],
  'library:readerPage': ["total"],
  'library:readerPageImage': ["page"],
  'library:readerPercent': ["percent"],
  'library:sleepMinutes': ["minutes"],
  'library:sleepStopsAt': ["time"],
  'library:sourceUnavailable': ["names"],
  'library:sourcesCount': ["count"],
  'library:timerRange': ["min"],
  'library:versionResume': ["name", "position"],
  'library:watchSyncOrigin': ["name"],
  'player:rewoundSubtitle': ["track"],
  'player:cacheSize': ["size"],
  'player:seekPosition': ["duration", "position"],
  'player:seekChapterPosition': ["chapter", "duration", "position"],
  'player:numberedTrack': ["number"],
  'player:numberedChapter': ["number"],
  'player:audioSourceOpenFailed': ["name"],
  'player:subtitleReadFailed': ["name"],
  'player:milliseconds': ["value"],
  'player:serverDirectStream': ["format"],
  'player:serverTranscode': ["format"],
  'player:delayDown': ["value"],
  'player:delayUp': ["value"],
  'player:backSeconds': ["value"],
  'player:forwardSeconds': ["value"],
  'player:outputMode': ["mode"],
  'vr:automaticLayout': ["layout"],
  'vr:spatialDepth': ["name"],
  'vr:unsupportedProjection': ["projection"],
  'vr:degrees': ["value"],
  'vr:metres': ["value"],
  'vr:shortDegrees': ["value"],
  'vr:shortMetres': ["value"],
} as const satisfies Partial<Record<MessageKey, readonly string[]>>;
