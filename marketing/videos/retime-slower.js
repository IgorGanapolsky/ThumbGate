// Build slowed per-scene narration from the published MP4 (Edge TTS is unreachable here): rubberband tempo, pitch kept.
const fs=require('fs'),os=require('os'),path=require('path'),{execFileSync:x}=require('child_process');
const {videos}=require('./scenes2.js');
const [name,tempo='0.82']=process.argv.slice(2);
const src=`/tmp/rt/${name}-wide-orig.mp4`;
const cues=[...fs.readFileSync(`/tmp/rt/${name}-wide-orig.vtt`,'utf8').matchAll(/(\d\d):(\d\d):(\d\d\.\d+) --> (\d\d):(\d\d):(\d\d\.\d+)/g)].map(m=>[(+m[2])*60+ +m[3],(+m[5])*60+ +m[6]]);
const sc=videos[name].scenes;
if(cues.length!==sc.length){console.error('cue/scene mismatch',cues.length,sc.length);process.exit(1)}
const dir=path.join(os.tmpdir(),'tg-audio-'+name);fs.rmSync(dir,{recursive:true,force:true});fs.mkdirSync(dir,{recursive:true});
sc.forEach((s,i)=>{const st=cues[i][0], en=cues[i][1]+0.05;
 const mp3=path.join(dir,`s${i}.mp3`);
 x('ffmpeg',['-y','-loglevel','error','-ss',String(st),'-t',String(en-st),'-i',src,'-vn','-af',`areverse,silenceremove=start_periods=1:start_threshold=-42dB,areverse,rubberband=tempo=${tempo}`,'-ar','44100','-ac','1',mp3]);
 fs.writeFileSync(path.join(dir,`s${i}.txt`),s.say);
 const d=x('ffprobe',['-v','error','-show_entries','format=duration','-of','csv=p=0',mp3]).toString().trim();
 console.log(name,i,'voice',d,'s  say-words',s.say.split(/\s+/).length);});
