#!/usr/bin/env node
import process from 'node:process';
import { execSync } from 'node:child_process';
import { copyFile, readdir, open, rm, appendFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { EOL } from 'node:os';
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import { demoData, users, styles as demoStyles, ago, fire } from './demo-data.js';
import { dht, P2PWebNetwork, agentTopic, alertTopic, canonicalTag, getContainingCells, location, deriveTopicIdBig, geoCellCenter } from '@yz-social/civildefense.io';
import {styles as radioStyles, streamingRootPath } from './common.js';
import { saveUrlToFile } from './utils.js';
const imageToUri = (await import('image-to-uri')).default;

const start = Date.now();
process.title = 'axona-alert-bot'; // Handy for debugging when you have lots of nodejs processes.
const extendedStyles = radioStyles.concat(demoStyles);
const extendedMap = {};
extendedStyles.forEach(extended => extendedMap[canonicalTag(extended)] = extended);

function splitSpace(arg) { // Handle space- or comma-delimited strings
  return arg.flatMap((item) => String(item).split(/[\s,]/));
}

// Command-line args. Here we use the yargs package to parse.
const argv = yargs(hideBin(process.argv))
      .usage(`Publish CivilDefense.io alerts.`)
      .env('ALERT')
      .option('tags', {
	type: 'string', array: true, coerce: splitSpace,
	default: extendedStyles.map(tag => canonicalTag(tag)),
	description: "Space-separated enumeration of canonical tags to publish (without emoji)."
      })
      .option('regions', {
	type: 'string', array: true, coerce: splitSpace,
	default: process.env.REGIONS_ARRAY || ['80'],
	description: "Restrict publication to these hex-code regions. (Empty means no restriction.)"
      })
      .option('fireScope', {
	type: 'string',
	default: 'none',
	choices: ['none', 'us', 'world', 'reuse-previous', 'test'],
	description: "What map should be used for fire data. If not 'none', adds fire to tags."
      })
      .option('kill', {
	type: 'string',
	default: 'killCache.txt',
	description: "If not empty, before publishing, kill the alerts and replies from the specified file that were published since the last kill, and clear the cache of identifying data in the file system."
      })
      .option('recordKill', {
	type: 'string',
	default: 'killCache.txt',
	description: "If not empty, record publications in the specified file for killing next run."
      })
      .option('dryRun', {
	type: 'boolean',
	default: false,
	description: "Skip actual publication."
      })
      .option('includeImages', {
	type: 'boolean',
	default: true,
	description: "Include any image attachments that may be in the data."
      })
      .option('agentHomes', {
	type: 'boolean',
	default: false,
	description: "Publish agent metadata to a single computable home region per agent. (False means to copy data to each region the agent publishes in.)"
      })
      .option('topicLimit', {
	type: 'number',
	default: 0,
	description: "If non-zero, specifies the maximum number of publications that should be made to a topic, skipping the rest."
      })
      .option('regionLimit', {
	type: 'number',
	default: 0,
	description: "If non-zero, specifies the maximum number of publications that should be made among all topics per region, skipping the rest. Does not split topics nor count attachments."
      })
      .option('pubHome', {
	type: 'string',
	default: '',
	description: "Overrides the home location of the node doing the publications and checking, as a hex region code. If not specified, the local default is used per civildefense.io/server/getLocation."
      })
      .option('bridgeUrl', {
	type: 'string',
	default: process.env.BRIDGE_URL || 'wss://bridge.axona.net',
	description: "Has anyone seen the bridge?"
      })
      .option('info', {
	alias: 'i',
	type: 'boolean',
	default: true,
	description: "Run with info logging."
      })
      .option('verbose', {
	alias: 'v',
	type: 'boolean',
	default: false,
	description: "Run with extra debug logging."
      })
      .option('logConnectivity', {
	type: 'boolean',
	default: false,
	description: "Log extra information about node connectivity."
      })
      .option('lookupFailedTopics', {
	type: 'boolean',
	default: false,
	description: "Log extra information about the lookup reachability of any topics that fail."
      })
      .option('metricsS', {
	type: 'number',
	default: 0,
	description: "Number of seconds to wait after first publish to a topic before requesting its metrics. A value of 0 does not collect metrics at all. Forces a pauseAfterPublishS of at least this time."
      })

      .option('throttleMs', {
	type: 'number',
	default: 1,
	description: "Number of milliseconds to pause between publish actions."
      })
      .option('subStaggerMs', {
	type: 'number',
	default: 1,
	description: "Milliseconds to wait between each topic subscription. 0 (default) subscribes to all topics at once (a burst); a positive value spreads them out, closer to how real subscribers arrive and a fairer test of the system under load."
      })
      .option('disconnectAfterPublish', {
	type: 'boolean',
	default: false,
	description: "Whether to disconnect the publisher before running confirmations. (Otherwise disconnects at exit.)"
      })
      .option('subTimeoutS', {
	type: 'number',
	default: 90,
	description: "If not dryRun or zero, subscribe to each topic for up to this number of seconds, to confirm that everything published to the topic was received. There will then be a second set of subscriptions made that will run for up to twice this number of seconds."
      })
      .option('pauseBeforeDeleteS', {
	type: 'number',
	default: 0,
	description: "Number of seconds to wait between joining and deleting."
      })
      .option('pauseBeforePublishS', {
	type: 'number',
	default: 0,
	description: "Number of seconds to wait after joining-or-deleting, before we start to publish."
      })
      .option('pauseAfterPublishS', {
	type: 'number',
	default: 0,
	description: "Number of seconds to wait after all publications, before disconnecting or proceeding."
      })
      .option('pauseBeforeRestartS', {
	type: 'number',
	default: 0,
	description: "Number of seconds to wait between disconnecting and re-joining for confirmation."
      })
      .option('pauseBeforeSubscribeS', {
	type: 'number',
	default: 0,
	description: "Number of seconds to wait between re-joining and subscribing."
      })
      .strict()
      .parse();

let {info, verbose, logConnectivity, tags, pubHome, regions, bridgeUrl, kill, recordKill, throttleMs, subStaggerMs, subTimeoutS, pauseBeforeDeleteS, pauseBeforePublishS, pauseAfterPublishS, disconnectAfterPublish, lookupFailedTopics, metricsS, pauseBeforeRestartS, pauseBeforeSubscribeS, includeImages, agentHomes, topicLimit, regionLimit, fireScope, dryRun} = argv; // yargs puts values in argv.
pauseAfterPublishS = Math.max(pauseAfterPublishS, metricsS);

let canonicalTags = tags.map(tag => canonicalTag(tag));
if (fireScope === 'none') canonicalTags = canonicalTags.filter(tag => tag !== 'fire');
else if (!canonicalTags.includes('fire')) canonicalTags.push('fire');

function log(...rest) { // If info, log args (with newline at end).
  if (!info && !verbose) return;
  console.log(new Date().toLocaleTimeString(), ...rest);
}
function blankLine() { // If info, log a blank line.
  if (info) console.log();
}
function tick() { // If info, output a dot, without a new line
  if (info) process.stdout.write('.');
}
function debug(...rest) { // If info, log args (with newline at end).
  if (!verbose) return;
  log(...rest);
}
var disconnectLogger = !logConnectivity ? undefined : console.log;

function pause(strings, ...values) { // E.g.: pause`Pausing for ${pauseBeforePublishS} seconds before publishing.`
  // Tagged template function that logs the interpolated string and pauses the first value amount of seconds.
  // The returned promise also has a cancel() method that will cancel the timeout.
  const zipped = strings.map((k, i) => [k, values[i] ?? '']).flat();
  const ms = values[0] * 1e3;
  log(zipped.join(''));
  let timer;
  let delay = new Promise(resolve => timer = setTimeout(resolve, ms));
  delay.cancel = () => clearTimeout(timer);
  return delay;
}

function makeURL({alertIdentifier, lat, lng, tag}) {
  const params = new URLSearchParams()
  params.set('lat', lat);
  params.set('lng', lng);
  params.set('alert', alertIdentifier);
  params.set('tags', encodeURIComponent(tag));
  return `/?${params.toString()}`;
}
function create() {
  return P2PWebNetwork.create({location: pubHome ? geoCellCenter(parseInt(pubHome, 16)) : location, infoLogger: info && log, debugLogger: verbose && debug, bridgeUrl});
}

// Create a p2p node and connect to the YZ network.
let networkNode = await create();

async function getUserIdentity(source, region) { // Promise the author identity labeled by source in the users dictionary, and add region to the list of regions in which it was used.
  let user = users[source];
  // A truthy user.identity is used in signWith, and also indicates that it was used this run.
  user.identity ||= await P2PWebNetwork.createAuthorIdentity({persistAs: source, store: {
    set(key, value) { /* noop */ },
    get(key) { return user.dump; }
  }});
  if (!region) return user.identity;
  const regions = (user.regions ||= []);
  if (!regions.includes(region)) regions.push(region);
  return user.identity
}

let totalKilled = 0;
if (kill) { // Delete everything that had been recorded in killCache.txt in previous runs, and then delete the file.
  const file = await open(kill).catch(error => (error.code !== 'ENOENT') && console.error(error));
  if (file) {
    await pause`Waiting ${pauseBeforeDeleteS} seconds before deleting previous run's publications.`;
    for await (const line of file.readLines()) {
      let {eventName, region, owner, killTag, source} = JSON.parse(line);
      const signWith = await getUserIdentity(source);
      //debug('kill', eventName, region, killTag, signWith.authorId);
      if (!dryRun) {
	if (!Array.isArray(killTag)) killTag = [killTag]; // Normally just one killTag, but chunked data has an array.
	for (const msgId of killTag) {
	  tick();
	  await networkNode.publish({eventName, region, owner, killTag:msgId, signWith});
	  if (throttleMs) await P2PWebNetwork.delay(throttleMs);
	}
      }
      totalKilled++;
    }
    if (!dryRun) rm(kill);
    blankLine();
  }
}

function recordForKill({eventName, region, owner, killTag, source}) { // Asynchronously add to Record in killCache.txt.
  if (!recordKill) return;
  return appendFile(recordKill, JSON.stringify({eventName, region, owner, killTag, source}) + EOL, 'utf8');
}
let totalPublications = 0;
let reportedSuccess = false;
const topics = {}; // Map topic JSON string => {nPublished, isChunk, run1: {nReceivedKill, nReceivedPub}, run2: same}
function countTopic(topic, msgIds) {
  const topicKey = JSON.stringify(topic);
  const isChunk = Array.isArray(msgIds);
  const data = topics[topicKey] ??= {nPublished: 0, published: new Set(), isChunk, run1: {nReceivedKill: 0, nReceivedPub: 0, received: new Set()}, run2: {nReceivedKill: 0, nReceivedPub: 0, received: new Set()}};
  data.nPublished += 1;
  totalPublications += isChunk ? msgIds.length : 1;
  if (isChunk) data.published.add(...msgIds);
  else data.published.add(msgIds);
  if (!metricsS || data.metrics) return;
  setTimeout(() => data.metrics = networkNode.peer.metrics(topic)
	     .then(metrics => {
	       debug('metrics for:', topic, metrics);
	       data.metrics = metrics;
	     }), metricsS * 1e3);
}
function record({eventName, region, owner, killTag, source}, msgIds) { // Asynchronously recordForKill and countTopic
  countTopic({name: eventName, region, owner}, msgIds || killTag);
  return recordForKill({eventName, region, owner, killTag, source});
}

async function publish({eventName, region, owner, source, ...options}) { // Publish to network.
  if (topicLimit) {
    const topic = {name: eventName, region, owner};
    const key = JSON.stringify(topic);
    const data = topics[key];
    if (data && (data.nPublished >= topicLimit)) {
      if (!data.notifiedOverLimit) {
	data.notifiedOverLimit = true;
	log('*** Over limit and skipping all further on topic', eventName);
      }
      return null;
    }
  }
  const signWith = await getUserIdentity(source, region);
  const msgId = dryRun ? Date.now() : await networkNode.publish({eventName, region, owner, ...options, signWith});
  debug('publish', eventName, region, source, signWith.authorId, msgId);
  await record({eventName, region, owner, killTag:msgId, source});
  if (throttleMs) await P2PWebNetwork.delay(throttleMs);
  return msgId;
}

// Post to CivilDefense.io (local network or shared, depending on the externaBaseURL).
let totalAlerts = 0, regionLimitCounts = {}, notifiedPublishLimits = {};
const publishInParallel = !throttleMs; //dht <= 0;
async function publishAlert({lat, lng, // location on the globe
			     label = '',
			     eventTime = ago(3), // Javscript timestamp
			     source = 'alert-bot', // Identifier key in users dictionary. (Not the handle.)
			     replies = [], // Additional information, if any.
			     topicWithDefaultIcon, // Hashtag with a leading emoji used as an icon on the map.
			     topicKey = canonicalTag(topicWithDefaultIcon) // Stripping off any leading emoji.
			    }) {
  if (!canonicalTags.includes(topicKey)) return;
  if (!Array.isArray(replies)) replies = [replies]; // Accept array or single reply.

  // First we publish the "alert" - which will appear as an icon on the map.  
  // If the user opens it, it has a timestamp and an identicon for the source string.
  // To do this, we actually publish to a series of different eventNames based on map position. See s2.js.
  const region = P2PWebNetwork.regionCode(lat, lng);
  const cells = getContainingCells(lat, lng);
  const first = replies[0];
  const nPubs = cells.length + (first ? cells.length : 0) + Math.max(replies.length - 1, 0);
  if (regionLimit) {
    regionLimitCounts[region] ||= 0;
    regionLimitCounts[region] += nPubs;
    if (regionLimitCounts[region] > regionLimit) {
      if (!notifiedPublishLimits[region]) log('*** Over region limit. Skipping remaining alerts in region', region.toString(16));
      notifiedPublishLimits[region] = true;
      return;
    }
  }
  async function pubAllCells({payload, issuedTime, hashtag, source, alert}) {
    const p1 = cell => publish({eventName: alertTopic(cell, topicKey), region, payload, issuedTime, hashtag, source, alert});
    if (publishInParallel) return (await Promise.all(cells.map(p1))).find(id => id);
    let alertIdentifier;
    for (const cell of cells) alertIdentifier = await p1(cell) || alertIdentifier;
    return alertIdentifier;
  }
  const alertIdentifier = await pubAllCells({payload: label ? {lat, lng, label} : {lat, lng}, source, issuedTime: eventTime, hashtag: topicWithDefaultIcon});
  for (const reply of replies) { // If there is more information, post that as a "reply" to the alertIdentifier.
    let payload = reply, replySource = source;
    if (reply.message) { // Each reply can be a string or an object with message and optional user and filename.
      const {message, user = source, filename, add = 1} = reply;
      eventTime += add * 60e3;
      replySource = user;
      payload = {message, lat, lng};
      if (filename && includeImages) {
	const dataURL = imageToUri(`./images/${filename}`); // Synchronous. Go figure.
	const blob = await P2PWebNetwork.dataURL2blob(dataURL, filename);
	const signWith = await getUserIdentity(replySource, region);
	const {topic:file, msgIds} = await networkNode.chunkifyBlob({blob, region, signWith, maxDimension: 0});
	debug('publish chunk', file, msgIds?.length, 'chunks.');
	payload.file = file;
	const {name, owner} = file;
	payload.name = filename;
	if (msgIds) { // Falsy for DHT="0" tests.
	  await record({eventName:name, region, owner, killTag:msgIds, source:replySource}, msgIds);
	}
	if (throttleMs) await P2PWebNetwork.delay(throttleMs);
      }
    } else {
      eventTime += 60e3;
    }
    const future = eventTime - Date.now();
    if (future > 0) throw new Error(`Reply "${payload.message || payload}" is in the future by ${future / 60e3} minutes.`);
    if (reply === first) await pubAllCells({alert: alertIdentifier, payload, issuedTime: eventTime, hashtag: topicWithDefaultIcon, source: replySource});
    else await publish({eventName: alertIdentifier, region,         payload, issuedTime: eventTime, hashtag: topicWithDefaultIcon, source: replySource});
  }
  totalAlerts++;
  if (!info) return;
  log(totalAlerts,  P2PWebNetwork.regionCode(lat, lng).toString(16), makeURL({alertIdentifier, lat, lng, tag: topicWithDefaultIcon}));
}

await pause`Waiting ${pauseBeforePublishS} seconds before publishing, ${throttleMs} ms apart.`;
blankLine();

////////////////////////////////////////////////////////////////////////////////////
// THE DATA

// Demo Data
for (const {lat, lng, eventTime, tag, replies, source = 'alert-bot', label = ""} of demoData) {
  const region = P2PWebNetwork.regionCode(lat, lng).toString(16);
  if (regions && !regions.includes(region)) continue;
  await publishAlert({lat, lng, eventTime, topicWithDefaultIcon: tag, replies, source, label});
}

// Radio Stations
for (const code of await readdir(streamingRootPath)) {
  if (regions && !regions.includes(code)) continue;
  const codeDir = `${streamingRootPath}/${code}`;
  for (const styleFileName of await readdir(codeDir).catch(error => console.log(error.message, codeDir) || [])) {
    const style = styleFileName.slice(0, -'.json'.length);
    const canonical = canonicalTag(style)
    if (!canonicalTags.includes(canonical)) continue; // optimization
    const extended = extendedMap[canonical];
    const path = `${codeDir}/${styleFileName}`;
    const dataModule = await import(path, {with: { type: 'json' }})
	  .catch(_ => {return {default: []};}); // Not all styles are present.
    for (const station of dataModule.default) {
      const {lat, lng, name, url, mime, homepage, favicon} = station;
      const title = new URL(homepage).host.replace(/^www\./, '');
      const msgId = await publishAlert({lat, lng, label:title, topicWithDefaultIcon: extended, replies: [
	{message: `<a href="${homepage}" target="_blank"><h3>${name}</h3></a> <audio controls><source src="${url}" type="${mime}" /></audio>`, user: 'RadioBrowser'}
      ]});
    }
  }
}

// NASA FIRMS Fire Data
if (canonicalTags.includes('fire')) {
  if (fireScope === 'test') {
    await copyFile('fireTest.csv', topicLimit ? 'fireReversed.csv' : 'fire.csv'); // We don't use the timestamps in 'test', so no need to actually reverse it.
  } else if ((fireScope !== 'reuse-previous') || !existsSync('fire.csv')) {
    await saveUrlToFile(
      fireScope !== 'world' ?
	'https://firms.modaps.eosdis.nasa.gov/data/active_fire/noaa-21-viirs-c2/csv/J2_VIIRS_C2_USA_contiguous_and_Hawaii_24h.csv' :
	'https://firms.modaps.eosdis.nasa.gov/data/active_fire/noaa-21-viirs-c2/csv/J2_VIIRS_C2_Global_24h.csv',
      'fire.csv');
    if (topicLimit) {
      execSync('tac fire.csv >fire.reversed', console.error); // If you don't have tac installed, you can do this in the shell: alias tac='tail -r'
    }
  }
  // If we're limiting to the first n publications in a topic, we need to reverse the data so that we're using the LAST n,
  // to get the same effect as a rollover that keeps the last n.
  const response = await open(topicLimit ? 'fire.reversed' : 'fire.csv').catch(console.error);
  if (response) {
    const cutoff = Date.now() - 24 * 60 * 60e3;
    let skipped = 0, counted = 0;
    for await (const line of response.readLines()) {
      if (line.startsWith('latitude')) continue;
      const [latitude,longitude,bright_ti4,scan,track,acq_date,acq_time,satellite,confidence,version,bright_ti5,frp,daynight] = line.split(',');
      if (confidence === 'low') continue;
      //if (confidence !== 'high') continue
      if (regions) {
	const region = P2PWebNetwork.regionCode(latitude, longitude).toString(16);
	if (!regions.includes(region)) continue;
      }
      const eventTime = (fireScope === 'test') ? Date.now() : new Date(`${acq_date}T${acq_time.slice(0, 2)}:${acq_time.slice(2)}Z`).getTime();
      if (eventTime < cutoff) {
	log('skipping expired event', new Date(eventTime));
	skipped++;
	continue;
      }
      await publishAlert({lat: latitude, lng: longitude, topicWithDefaultIcon: fire, source: 'firms', eventTime});
      counted++;
    }
    log('expired:', skipped, 'included:', counted);
  }
}

// Publish the handle/avatar for each reporting user.
for (const key of Object.keys(users)) {
  let {handle, avatar, identity, regions = []} = users[key];
  const owner = regions.length && identity.authorId;
  if (regions.length && agentHomes) { // If we define a single home region for each agent.
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(owner));
    const bytes = new Uint8Array(hash);
    const rawCode = bytes[0]; // hash is distributed uniformly, so it doesn't matter which we take.
    const region = rawCode < 0xcf ? rawCode : rawCode & 0x3f; // Wrap around when we get to reserved regions.
    regions = [region];
  }
  const issuedTime = Date.now();
  for (const region of regions) {
    if (handle) await publish({eventName: agentTopic('handle', owner), region, owner, payload: handle, issuedTime, source: key});
    if (avatar && includeImages) await publish({eventName: agentTopic('avatar', owner), region, owner, payload: imageToUri(`./images/${avatar}`), issuedTime, source: key});
  }
}

blankLine();
log(`Deleted ${totalKilled} previous publications and then posted ${totalAlerts} alerts with ${totalPublications} total publications in ${Object.keys(topics).length} topics, in ${(Date.now() - start).toLocaleString()} ms.`);
await pause`Waiting ${pauseAfterPublishS} seconds before ${disconnectAfterPublish ? 'disconnecting the publishing node' : 'proceeding'}.`;
debug("publisher's roots:", networkNode.peer.health().axonRoles.filter(r => r.isRoot).map(r => r.topic));
if (disconnectAfterPublish) {
  await networkNode.disconnect(disconnectLogger);
  networkNode = null;
}

if (!dryRun && subTimeoutS) {
  let totalDuplicates = 0;
  async function check(key) {
    blankLine();
    await pause`Waiting ${pauseBeforeRestartS} seconds before ${networkNode ? 'confirming' : 'creating new node to confirm'} delivery for ${key}.`;
    if (!networkNode) {
      networkNode = await create();
      await pause`Waiting ${pauseBeforeSubscribeS} seconds before subscribing with this node.`;
    }
    const topicStrings = Object.keys(topics);
    log(`Subscribing to ${topicStrings.length} topics${subStaggerMs ? ` (staggered ${subStaggerMs}ms apart)` : ''}.`);
    const receivedAll = [];
    const startSub = topicString => {
      const {name, region, owner} = JSON.parse(topicString);
      const topicData = topics[topicString];
      const {promise, resolve} = Promise.withResolvers();
      const handler = ({deleted, tag, topic}) => {
	if (topicData.isChunk) topicData[key].nReceivedPub++;
	else if (deleted) topicData[key].nReceivedKill++;
	else if (topicData.published.has(tag)) {
	  if (topicData[key].received.has(tag)) {
	    totalDuplicates++;
	    //log('*** RECEIVED DUPLICATE ***', region.toString(16), name, tag.slice(0, 30), topic ? '' : 'no topic received by handler');
	  }
	  else topicData[key].nReceivedPub++;
	  topicData[key].received.add(tag);
	}
	debug(key, deleted ? 'deleted' : 'received', topicString, topicData);
	if (topicData[key].nReceivedPub >= topicData.nPublished) resolve();
      };
      receivedAll.push(promise);
      return topicData.isChunk ?
	networkNode.assembleChunkedDataURL({name, region, owner}, {timeoutMs: subTimeoutS * 1e3}).then(handler) :
	networkNode.subscribe({eventName: name, region, owner, handler});
    };
    if (subStaggerMs) {                       // spread subscribes out — a fairer, more realistic test
      for (const topicString of topicStrings) {
	await startSub(topicString);
	await P2PWebNetwork.delay(subStaggerMs);
      }
    } else {                                  // default: all at once (a burst)
      await Promise.all(topicStrings.map(startSub));
    }
    // Wait for everyone to report.
    // Report any incorrect results.
    const start = Date.now();
    let delay;
    const success = await Promise.race([
      Promise.all(receivedAll),
      delay = pause`Waiting up to ${subTimeoutS} seconds for subscriptions to fire.`
    ]);
    delay.cancel(); // Do not leave timeout going after we get a successful response.
    if (success) log(`Successfully received at least the expected events in ${(Date.now() - start).toLocaleString()} ms.`);
    else {
      log("FAILED to receive all events.");
      for (const topicString in topics) {
	const topicData = topics[topicString];
	if (topicData[key].nReceivedPub !== topicData.nPublished) {
	  if (topicData.nPublished > 1000) {
	    log(`topic ${topicString} published ${topicData.nPublished} during rollover.`);
	  } else if (lookupFailedTopics) {
	    const topicIdentifier = await deriveTopicIdBig(JSON.parse(topicString));
	    const lookup = await networkNode.peer.lookup(topicIdentifier);
	    lookup.path = lookup.path.map(big => big.toString(16));
	    log(`topic ${topicString} ${topicIdentifier.toString(16)} lookup:`, lookup);
	  }
	}
      }
    }
    await networkNode.disconnect(disconnectLogger);
    //await networkNode.fastDisconnect(disconnectLogger);
    networkNode = null;
  }
  await check('run1');
  // subTimeoutS *= 2;
  // pauseBeforeSubscribeS *= 2;
  await check('run2');
  blankLine();
  let nPubFails = 0, nKillFails = 0, nDeviations = 0, max = 0;
  for (const topicString in topics) {
    const {nPublished, run1, run2, metrics} = topics[topicString];
    max = Math.max(max, nPublished);
    if (nPublished !== run1.nReceivedPub || nPublished !== run2.nReceivedPub) {
      nPubFails++;
      if (run1.nReceivedPub !== run2.nReceivedPub) nDeviations++;
      log(`Topic ${topicString} published ${nPublished} but received ${run1.nReceivedPub} and ${run2.nReceivedPub} events!`);
      if (metricsS) log(`metrics ${metricsS} seconds after publish:`, metrics);
    } else if (run1.nReceivedKill || run2.nReceivedKill) {
      nKillFails++;
      if (run1.nReceivedKill !== run2.nReceivedKill) nDeviations++;
      log(`Topic ${topicString} received ${runl1.nReceivedKill} and ${runl2.nReceivedKill} events!`);
    } //else log(`(Topic ${topicString} published ${nPublished} and succesfully received ${run1.nReceivedPub}/${run2.nReceivedPub} events.)`);
  }
  blankLine();
  log(`There were ${nPubFails} pubs and ${nKillFails} kills with mismatched events (of which ${nDeviations} failures are different between run1 and run2), from the ${totalPublications} total publications (${totalAlerts} alerts in ${Object.keys(topics).length} topics), and ${totalKilled} previous kills.`);
  log(`Busiest topic had ${max} publications.`);
  log(`${totalDuplicates ? 'DUPLICATES: ': ''}A total of ${totalDuplicates} redundant subscription callbacks were fired.`);
  if (nPubFails || nKillFails) process.exit(1);
}
log('Done.');
process.exit(0); // In case there's something holding us open.
