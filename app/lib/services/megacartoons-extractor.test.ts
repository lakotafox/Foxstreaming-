import assert from 'node:assert/strict';
import test from 'node:test';
import { cartoonMediaUrl, cartoonSlug, extractMegaCartoonsStreams, matchCartoonSeries, matchesCartoonPage } from './megacartoons-extractor.ts';

test('original cartoons cannot be confused with their same-name reboots', () => {
  assert.equal(matchCartoonSeries('Ben 10', 2005), 'ben-10');
  assert.equal(matchCartoonSeries('Ben 10', 2016), undefined);
  assert.equal(matchCartoonSeries('The Powerpuff Girls', 2016), undefined);
  assert.equal(matchCartoonSeries('Kappa Mikey', 2006), undefined);
  assert.equal(matchCartoonSeries('DuckTales', 2017), 'ducktales');
  assert.equal(matchCartoonSeries('DuckTales', 1987), undefined);
});
test('an episode title needs a matching series and tolerates typography only', () => {
  assert.equal(matchesCartoonPage('SpongeBob SquarePants - Help Wanted', 'Help Wanted', 'SpongeBob SquarePants', 'Help Wanted'), true);
  assert.equal(matchesCartoonPage('SpongeBob SquarePants - Help Wanted', 'Help Wanted', 'Teen Titans', 'Help Wanted'), false);
  assert.equal(matchesCartoonPage('SpongeBob SquarePants - Help Wanted', 'Help Wanted', 'SpongeBob SquarePants', 'Reef Blower'), false);
  assert.equal(cartoonSlug('Gary’s “New” Toy!'), 'garys-new-toy');
  assert.equal(matchesCartoonPage('Moonvasion! - DuckTales', 'Moonvasion!', 'DuckTales', 'Moonvasion!'), true);
  assert.equal(matchesCartoonPage('DuckTales - Different Episode', 'Moonvasion!', 'DuckTales', 'Moonvasion!'), false);
});
test('media stays in the matched series on the catalog CDN', () => {
  assert.equal(cartoonMediaUrl('https://ww.megacartoons.net/cartoons/spongebob-squarepants/help-wanted.mp4', 'spongebob-squarepants').hostname, 'ww.megacartoons.net');
  for (const url of ['http://ww.megacartoons.net/cartoons/spongebob-squarepants/a.mp4', 'https://127.0.0.1/cartoons/spongebob-squarepants/a.mp4', 'https://ww.megacartoons.net.evil.com/cartoons/spongebob-squarepants/a.mp4', 'https://ww.megacartoons.net/cartoons/ben-10/a.mp4', 'https://ww.megacartoons.net/cartoons/spongebob-squarepants/a.mp4?url=http://localhost']) {
    assert.throws(() => cartoonMediaUrl(url, 'spongebob-squarepants'));
  }
});
test('the sister catalog is allowed only for its distinct DuckTales entry', () => {
  assert.equal(cartoonMediaUrl('https://ww.funniermoments.net/cartoons/ducktales/moonvasion.mp4', 'ducktales').hostname, 'ww.funniermoments.net');
  assert.throws(() => cartoonMediaUrl('https://ww.funniermoments.net/cartoons/spongebob-squarepants/help-wanted.mp4', 'spongebob-squarepants'));
  assert.throws(() => cartoonMediaUrl('https://ww.megacartoons.net/cartoons/ducktales/moonvasion.mp4', 'ducktales'));
});

test('unsupported inputs fail without opening a browser or requesting metadata', async () => {
  for (const args of [['../secret', 'tv', 1, 1], ['387', 'movie'], ['387', 'tv', 1, 0], ['387', 'tv', 1.5, 1]] as const) {
    assert.equal((await extractMegaCartoonsStreams(args[0], args[1], args[2], args[3])).success, false);
  }
});
