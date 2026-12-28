// Build slowed per-scene narration from a published MP4 (use when Edge TTS is unreachable): rubberband tempo, pitch kept.
//   node retime-slower.js <video> [tempo=0.82] [srcDir=/tmp/rt]
// srcDir must hold <video>-wide-orig.mp4 and <video>-wide-orig.vtt (copies of the originally published wide file and
// its captions, e.g. from `git show <old-sha>:public/media/explainers/<video>-wide.mp4`). Writes the per-scene audio
// cache in $TMPDIR/tg-audio-<video> that render2.js reads (replaces any earlier cache for that video).
// The `say` lines in scenes2.js must still match what the source MP4 says: if one was edited, delete that scene's
// cache files afterwards so render2.js synthesizes it again instead of reusing the old recording.
const fs=require('fs'),os=require('os'),path=require('path'),{execFileSync:x}=require('child_process');
const {videos}=require('./scenes2.js');
const [name,tempo='0.82',srcDir='/tmp/rt']=process.argv.slice(2);
const src=`${srcDir}/${name}-wide-orig.mp4`;
const cues=[...fs.readFileSync(`${srcDir}/${name}-wide-orig.vtt`,'utf8').matchAll(/(\d\d):(\d\d):(\d\d\.\d+) --> (\d\d):(\d\d):(\d\d\.\d+)/g)].map(m=>[(+m[2])*60+ +m[3],(+m[5])*60+ +m[6]]);
const sc=videos[name].scenes;
if(cues.length!==sc.length){console.error('cue/scene mismatch',cues.length,sc.length);process.exit(1)}
const final=path.join(os.tmpdir(),'tg-audio-'+name);
// extract into a temporary directory and swap it in only after every scene succeeded, so a failure keeps the old cache
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'tg-retime-'));
sc.forEach((s,i)=>{const st=cues[i][0], en=cues[i][1]+0.05;
 const mp3=path.join(dir,`s${i}.mp3`);
 x('ffmpeg',['-y','-loglevel','error','-ss',String(st),'-t',String(en-st),'-i',src,'-vn','-af',`areverse,silenceremove=start_periods=1:start_threshold=-42dB,areverse,rubberband=tempo=${tempo}`,'-ar','44100','-ac','1',mp3]);
 fs.writeFileSync(path.join(dir,`s${i}.txt`),s.say);
 const d=x('ffprobe',['-v','error','-show_entries','format=duration','-of','csv=p=0',mp3]).toString().trim();
 console.log(name,i,'voice',d,'s  say-words',s.say.split(/\s+/).length);});
fs.rmSync(final,{recursive:true,force:true});fs.renameSync(dir,final);
