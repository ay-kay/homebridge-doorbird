/* Copyright(C) 2026, Andreas Kurtz. All rights reserved.
 *
 * doorbird-util.ts: Small helpers shared across homebridge-doorbird.
 */

import { isKeyframe } from "homebridge-plugin-utils";

// Credentials embedded in a URL: scheme://user:password@host. The match runs to the last @ before the path, so a password with an @ is covered.
const URL_CREDENTIALS = /([a-z][a-z0-9+.-]*:\/\/)[^\s/]+@/gi;

// Mask the credentials in every URL within a text, so error messages and FFmpeg command lines can be logged safely.
export function redactUrl(text: string): string {
  return text.replace(URL_CREDENTIALS, "$1<redacted>@");
}

// The livestream buffer's FFmpeg maps the Doorbird's video first, so it is track 1 of the fMP4 it writes.
export const BUFFER_VIDEO_TRACK_ID = 1;

interface Box {
  offset: number;
  size: number;
  type: string;
}

// The boxes between start and end of an fMP4 buffer, stopping at the first one that does not fit.
function boxes(data: Buffer, start: number, end: number): Box[] {
  const found: Box[] = [];

  for(let offset = start; (offset + 8) <= end;) {
    const size = data.readUInt32BE(offset);

    if((size < 8) || ((offset + size) > end)) {
      break;
    }

    found.push({ offset, size, type: data.toString("latin1", offset + 4, offset + 8) });
    offset += size;
  }

  return found;
}

// Whether an fMP4 fragment starts a video keyframe. isKeyframe() from homebridge-plugin-utils reads only the first track fragment, and the
// buffer's audio-only fragments, which FFmpeg keeps writing when the Doorbird's video ends, have their samples flagged as sync samples: to it
// they look like keyframes. We look at the video track's fragment alone.
export function isVideoKeyframe(fragment: Buffer, trackId = BUFFER_VIDEO_TRACK_ID): boolean {
  const moof = boxes(fragment, 0, fragment.length).find((box) => box.type === "moof");

  if(!moof) {
    return false;
  }

  for(const traf of boxes(fragment, moof.offset + 8, moof.offset + moof.size).filter((box) => box.type === "traf")) {
    const tfhd = boxes(fragment, traf.offset + 8, traf.offset + traf.size).find((box) => box.type === "tfhd");

    // The tfhd is a full box: version and flags, then the track ID.
    if(!tfhd || (tfhd.size < 16) || (fragment.readUInt32BE(tfhd.offset + 12) !== trackId)) {
      continue;
    }

    // Hand isKeyframe() a moof that holds only the video track fragment.
    const header = Buffer.alloc(8);

    header.writeUInt32BE(8 + traf.size);
    header.write("moof", 4, "latin1");

    return isKeyframe(Buffer.concat([ header, fragment.subarray(traf.offset, traf.offset + traf.size) ]));
  }

  return false;
}
