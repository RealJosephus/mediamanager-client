// The emulator only has the public TV app. The account below is deliberately
// separate from the playback, local files and management test accounts.
export function homeFixture() {
  const account = '84'.repeat(16), server = 'gallery-account', token = 'tv-layout-token';
  const user = { Id: account, Name: 'reader', ServerId: server, Configuration: {}, Policy: { IsAdministrator: false, EnableLiveTvAccess: false } };
  const path = 'Users/' + account;
  const movies = { Id: '8', Name: 'Weekends', Type: 'CollectionFolder', CollectionType: 'movies' };
  const rows = [
    { Id: 'custom', SectionType: 'items', CustomName: 'Hiking', ItemTypes: ['Movie'], DisplayMode: 'tv',
      Query: { IsPlayed: false, CollectionTypes: ['movies'], TagIds: ['91'] }, SortBy: 'SortName', SortOrder: 'Ascending' },
    { Id: 'watch', SectionType: 'playlist', CustomName: 'Watch later', ParentId: '51' },
  ];
  const tags = [{ Id: '91', Name: 'Quiet' }, { Id: '92', Name: 'Alpine' }];
  const playlists = [{ Id: '51', Type: 'Playlist', Name: 'Evening' }, { Id: '52', Type: 'Playlist', Name: 'Weekend' }];
  return (req, res, route, query, body, record, json) => {
    const page = (Items, TotalRecordCount = Items.length) => json(200, { Items, TotalRecordCount });
    if (route === 'System/Info/Public') return json(200, {
      ProductName: 'Emby Server', ServerName: 'Gallery', Version: '4.10.1.0', Id: server, StartupWizardCompleted: true,
    });
    if (route === 'System/Ping') return res.writeHead(200).end('Emby Server');
    if (route === 'Users/AuthenticateByName' && req.method === 'POST') {
      if (body?.Username !== user.Name || body.Pw !== 'tv-sections' || req.headers['x-emby-token']) return json(401, {});
      record({ login: true });
      return json(200, { User: user, AccessToken: token, ServerId: server });
    }
    if (req.headers['x-emby-token'] !== token) return json(401, {});
    if (route === path || route === 'Users/Me') return json(200, user);
    if (route === path + '/Views') return page([movies]);
    if (route === 'usersettings/' + account) return json(200, {});
    if (route === 'Localization/Cultures') return json(200, [
      { TwoLetterISOLanguageName: 'en', ThreeLetterISOLanguageName: 'eng', DisplayName: 'English' },
      { TwoLetterISOLanguageName: 'ja', ThreeLetterISOLanguageName: 'jpn', DisplayName: 'Japanese' },
    ]);
    if (route === path + '/HomeSections') {
      if (req.method === 'GET') {
        record({ display: query.get('displayMode'), editing: query.get('isEditMode') === 'true' });
        return json(200, rows);
      }
      const index = rows.findIndex(row => row.Id === body?.Id);
      if (req.method !== 'POST' || index < 0 || body.SectionType !== rows[index].SectionType) return json(400, {});
      rows[index] = body;
      record({ saved: body });
      return res.writeHead(204).end();
    }
    if (route === path + '/Sections/custom/Items' || route === path + '/Sections/watch/Items') {
      const hiking = route.endsWith('/custom/Items'), updated = hiking ? rows[0].Query.TagIds.includes('92') : rows[1].ParentId === '52';
      record({ section: hiking ? 'custom' : 'watch', updated });
      return page([{ Id: hiking ? '25' : '26', Type: 'Movie', RunTimeTicks: 1_000_000_000,
        Name: hiking ? updated ? 'Alpine ridge' : 'Cliff walk' : updated ? 'Summit' : 'Sea breeze' }]);
    }
    const lists = route === path + '/Items' && query.get('IncludeItemTypes') === 'Playlist';
    if (route === 'Tags' || lists) {
      const ids = query.get(lists ? 'Ids' : 'OuterIds'), search = query.get('SearchTerm')?.toLowerCase(), start = Number(query.get('StartIndex'));
      if (query.get('UserId') !== account || query.has(lists ? 'OuterIds' : 'Ids')
        || !lists && query.get('IncludeItemTypes') !== 'Movie') return json(403, {});
      record({ group: lists ? 'playlists' : 'tags', ids, search, start });
      const items = (lists ? playlists : tags).filter(row => (!ids || ids.split(',').includes(row.Id)) &&
        (!search || row.Name.toLowerCase().includes(search)));
      return page(items.slice(start, start + 1), items.length);
    }
    if (route === 'Sessions/Capabilities/Full' || route === 'Sessions/Logout') return res.writeHead(204).end();
    return json(404, {});
  };
}
