/**
 * Local UI development server. All bridge actions use synthetic in-memory state.
 * No Orca agent, Google API, credentials, or real project is touched.
 * Import createPreviewModel() to inspect fixtures without starting a server.
 */
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createRun, claimNode, recordLaunch, applyReport, pauseRun, resumeRun, cancelRun, templateGraph } from '../src/engine.mjs';
import { dayKey, previousDay } from '../src/today.mjs';
import { createFocus } from '../src/focus.mjs';
import { projectState } from '../src/views.mjs';
import { classifyStages } from '../src/preflight.mjs';
import { scopedGraph } from '../src/scope.mjs';
import { profileAssignments } from '../src/profile.mjs';
import { summarizeApp } from '../src/play.mjs';
import { appStatuses, appReleases } from '../src/appstore.mjs';
import { deflateSync, crc32 } from 'node:zlib';
import { pixelSamples, previewResearch, previewTarget } from './previewpixel.mjs';
import { createPreviewQueue } from './previewqueue.mjs';

const PREVIEW_STAMP = Date.parse('2026-11-19T05:00:00.000Z');
const clone = value => structuredClone(value);
const projectsSample = [
  ['moon-habit','달빛 습관'], ['quiet-notes','고요 메모'], ['one-bite','한입 레시피'],
  ['afternoon-walk','오후 산책'], ['green-water','초록 물주기'], ['pocket-budget','작은 가계부'],
  ['daily-sentence','하루 문장'], ['star-reading','별빛 독서'], ['one-page','한 장 일기'],
  ['focus-timer','집중 타이머'], ['stretch-day','오늘 스트레칭'], ['bookshelf','책장 정리'],
  ['cloud-weather','구름 날씨'], ['mood-check','마음 체크'],
];
const roles = {research:'grok',brief:'codex',architecture:'codex',design:'cursor',assets:'gemini',build:'codex',test:'claude',policy:'claude',listing:'grok',internal:'codex',release:'codex'};
const iso = stamp => new Date(stamp).toISOString();

// The same summary projection Orca pushes (limits, waiting reasons, cleanup included).
const compactState = state => projectState(state, 'summary');
function fillPassed(node, stamp, prefix) {
  node.status='passed';node.attempts=1;node.reviewAttempts=1;
  node.report={outcome:'passed',summary:'미리보기 자료 · 실제 작업이나 검증 결과가 아닙니다.',
    evidence:[{kind:'artifact',path:prefix+'/'+node.id+'/example.md'},{kind:'artifact',path:prefix+'/'+node.id+'/notes.md'}]};
  node.review={outcome:'passed',summary:'화면 검토를 위한 독립 검토 예시입니다.',
    evidence:[{kind:'artifact',path:prefix+'/'+node.id+'/review.md'}]};
  node.receipt={path:prefix+'/'+node.id+'/result.json',at:iso(stamp),phase:'review',
    artifacts:[{path:prefix+'/'+node.id+'/review.md',size:128,sha256:'preview-only'}]};
  node.history=Array.from({length:3},(_,index)=>({at:iso(stamp-(3-index)*60000),type:'preview',summary:'샘플 단계 이력 '+(index+1)}));
  if(node.id==='research')Object.assign(node.report,previewResearch());
  if(node.id==='brief')Object.assign(node.report,previewTarget());
}

export function createPreviewModel({ liveAt = PREVIEW_STAMP, focusNow = Date.now } = {}) {
  let focusState;
  const focus = createFocus({ now: focusNow, storage: {
    get: () => focusState,
    set: (_key, value) => { focusState = clone(value); },
  } });
  const stamp=PREVIEW_STAMP,date=dayKey(stamp),yesterdayDate=previousDay(date);
  let sequence=0,clockStep=0;
  const tick=()=>stamp+(++clockStep)*60000;
  const projects=projectsSample.map(([slug,label],index)=>({id:index?'preview-project-'+(index+1):'preview-project',name:slug,displayName:label,kind:'git',hostId:'local',path:'/example/'+slug}));
  const workspaces=projects.map((project,index)=>({id:index?'preview-workspace-'+(index+1):'preview-workspace',
    projectId:project.id,name:projectsSample[index][1],project:project.name,path:project.path,
    hostId:'local',kind:'worktree',branch:'neon/preview-'+(index+1),
    status:{state:['working','inactive','working','permission'][index]??'inactive',unread:false,terminalCount:1,lastActivityAt:stamp-index*60000}}));
  let sample=createRun({id:'preview-demo',goal:'달빛 습관 · 하루 5분 루틴 앱',projectId:'preview-project',maxConcurrency:2,now:stamp-86400000});
  for(const node of sample.nodes) {
    node.agent=roles[node.id];node.reviewer='claude';
    if(['research','brief','architecture','design','assets'].includes(node.id)) fillPassed(node,stamp-3600000,'preview/demo');
  }
  sample.workspaceId='preview-workspace';sample.workspacePath='/example/moon-habit';sample.started=true;
  sample=claimNode(sample,'build',{phase:'work',nonce:'preview-nonce',now:liveAt-74000});
  sample=recordLaunch(sample,'build',{nonce:'preview-nonce',terminalId:'preview-terminal',workspaceId:'preview-workspace',now:liveAt-74000});
  sample.jobs=sample.nodes.filter(node=>node.status==='passed').map(node=>({nodeId:node.id,nonce:'preview-finished-'+node.id,terminalId:'preview-finished-'+node.id,state:'completed'}));
  sample.jobs.push({nodeId:'build',nonce:'preview-nonce',terminalId:'preview-terminal',state:'running',agent:'codex',phase:'work',attempt:1,startedAt:iso(liveAt-74000),agentState:'waiting',lastAgentEventAt:liveAt-30000});
  sample.nodes.find(node=>node.id==='architecture').attempts=2; // the sample ledger has a retried architecture session
  sample.usage=previewUsage(sample,liveAt);

  const archivedRuns=Array.from({length:3},(_,index)=>{
    const run=createRun({id:'preview-archive-'+(index+1),goal:projectsSample[index+1][1]+' · 이전 작업 샘플',
      projectId:projects[index+1].id,now:stamp-(index+2)*86400000});
    run.workspaceId=workspaces[index+1].id;run.workspacePath=workspaces[index+1].path;
    run.status=index===1?'cancelled':'completed';run.started=true;
    run.updatedAt=iso(stamp-(index+1)*3600000);run.archivedAt=run.updatedAt;
    const passed=index===1?6:run.nodes.length;
    for(const [position,node] of run.nodes.entries()) {
      node.agent=roles[node.id];node.reviewer='claude';
      if(position<passed)fillPassed(node,stamp-(index+1)*3600000,'preview/archive-'+(index+1));
    }
    run.jobs=run.nodes.filter(node=>node.status==='passed').map(node=>({nodeId:node.id,nonce:'preview-archive-'+index+'-'+node.id,state:'completed'}));
    return run;
  });
  const improved=improvementSample(stamp),diagnosed=diagnosisSample(stamp),unstructured=unstructuredDiagnosisSample(stamp);
  const state={version:1,revision:1,build:{label:'v0.2.0 · preview · 개발 폴더'},runs:[...pixelSamples(liveAt),sample,speedSample(stamp),improved,diagnosed,unstructured,...kindSamples(stamp),unsavedCancelSample(stamp)],archivedRuns,projects,workspaces,
    context:{workspaceId:'preview-workspace',displayName:'달빛 습관',branch:'neon/preview-1',terminals:[]},
    providers:['codex','claude','cursor','grok','antigravity','gemini','opencode','kiro'],
    agents:[
      {terminalId:'preview-terminal',agent:'codex',title:'앱 구현 · 데모',state:'working',stateStartedAt:liveAt-74000},
      {sessionId:'preview-chat',agent:'claude',title:'디자인 검토 · 미리보기',state:'working',stateStartedAt:liveAt-320000},
    ],warnings:[]};
  const notes=workspaces.map((workspace,index)=>({
    id:'preview-note-'+(index+1),workspaceId:workspace.id,projectName:workspace.project,
    state:workspace.name+'의 '+['화면 구조와 입력 상태를 정리했습니다.','테스트 범위와 다음 수정 항목을 정리했습니다.','MVP 범위와 보류할 기능을 정했습니다.'][index%3],
    next:['주요 화면을 연결하고 전환 상태를 확인합니다.','오류 상황을 재현하고 필요한 테스트를 추가합니다.','핵심 기능을 구현하고 독립 검토를 요청합니다.'][index%3],
    why:'미리보기용 인계 기록입니다.',hold:['알림 시간 기본값','오프라인 저장 정책','첫 화면 안내 문구'][index%3],
    verified:index%3===2?'':'미리보기 데이터 · 실제 테스트 결과 아님',
    at:iso(stamp-86400000-index*1200000),day:yesterdayDate,verificationFreshness:['fresh','stale','unknown'][index%3],
    launch:index===3?{mode:'next',status:'uncertain',at:iso(stamp-80000000)}:null, // one start whose result Orca never confirmed
  }));
  const allRuns=[sample,...archivedRuns];
  const eventTitles=['제품 목표와 완료 기준을 정리했습니다.','화면 설계 검토를 마쳤습니다.','구현 작업에 담당자를 배정했습니다.','테스트 결과와 남은 일을 정리했습니다.','다음 단계의 준비 범위를 확인했습니다.'];
  const todayEvents=Array.from({length:20},(_,index)=>{
    const run=allRuns[index%allRuns.length];
    return {id:'preview-today-event-'+(index+1),at:iso(stamp-index*900000),day:date,type:'runtime',
      summary:eventTitles[index%eventTitles.length]+' (샘플)',goal:run.goal,runId:run.id,nodeId:['brief','design','build','test','internal'][index%5]};
  });
  const yesterdayEvents=Array.from({length:8},(_,index)=>{
    const run=allRuns[index%allRuns.length];
    return {id:'preview-yesterday-event-'+(index+1),at:iso(stamp-86400000-index*1800000),day:yesterdayDate,type:'runtime',
      summary:eventTitles[(index+1)%eventTitles.length]+' (샘플)',goal:run.goal,runId:run.id};
  });
  for(const run of allRuns)run.events=[...yesterdayEvents,...todayEvents].filter(event=>event.runId===run.id).sort((a,b)=>a.at.localeCompare(b.at));
  const today={date,yesterdayDate,timeZone:'Asia/Seoul',notes,todayEvents,yesterdayEvents,undatedEvents:[],lastActiveDay:yesterdayDate,
    worklogs:[{project:'moon-habit',day:yesterdayDate,sourcePath:'/example/journal/moon-habit/'+yesterdayDate+'.md',
      text:'# 미리보기 일지\n\n이 문서는 실제 파일에서 읽은 기록이 아닙니다.\n화면 설계와 다음 구현 범위를 보여 주기 위한 고정 샘플입니다.'}],
    sessions:[{sessionId:'preview-session-1',workspaceId:'preview-workspace',agent:'codex',title:'루틴 타이머 설계 · 샘플',updatedAt:iso(stamp-86400000),messageCount:12},
      {sessionId:'preview-session-2',workspaceId:'preview-workspace-2',agent:'claude',title:'메모 편집 흐름 검토 · 샘플',updatedAt:iso(stamp-90000000),messageCount:8}],
    sessionsTruncated:false,warnings:[]};
  // One app per production row state; the summary comes from src/play.mjs so the preview shows the real mapping.
  const playApp=(slug,name,tracks)=>({packageName:'com.example.'+slug,name:name+' (미리보기)',storeUrl:'https://play.google.com/store/apps/details?id=com.example.'+slug,tracks,...summarizeApp(tracks)});
  const observed=(track,releases,extra={})=>({track,observedAt:iso(stamp),stale:false,error:null,releases,...extra});
  const release=(name,code,state)=>({name,versionCodes:[code],state});
  const accounts=[{id:'preview-account',name:'샘플 개발자 계정',developerId:'1000000000000000000',packages:['com.example.moonhabit','com.example.quietnotes'],tracks:['production','internal'],hasCredential:false,
    checkedAt:iso(stamp),discovery:{observedAt:iso(stamp),stale:false},apps:[
      playApp('moonhabit','달빛 습관',[observed('production',[release('0.9.0','9','published'),release('1.0.0','10','in_review')]),
        observed('internal',[release('1.0.1','11','published')],{observedAt:iso(stamp-86400000),stale:true,error:{message:'429 · 미리보기용 API 제한 상태'}})]),
      playApp('quietnotes','고요 메모',[observed('production',[release('2.0.0','20','not_approved')]),observed('internal',[release('2.0.0','20','published')])]),
      playApp('sunrise','해돋이 알람',[observed('production',[release('3.1.0','31','published')]),observed('internal',[release('3.2.0','32','draft')])]),
      playApp('raindrop','빗방울 일기',[observed('production',[release('1.0.0','5','draft')]),observed('internal',[release('1.0.0','5','in_review')])]),
      playApp('starmap','별자리 지도',[observed('production',[release('0.1.0','2','in_review')]),observed('internal',[])]),
      playApp('leafnote','나뭇잎 노트',[observed('production',[release('1.4.0','14','approved_not_published')]),observed('internal',[])]),
      playApp('pebble','조약돌 퍼즐',[observed('production',[]),observed('internal',[release('0.0.1','1','published')])]),
      playApp('cloudwalk','구름 산책',[observed('production',[release('2.2.0','22','published')],{observedAt:iso(stamp-86400000*2),stale:true}),observed('internal',[])]),
    ]}];
  // Play app ↔ project links (src/playlinks.mjs); the rejected app shows the reason field.
  let links=[{accountId:'preview-account',developerId:'1000000000000000000',accountName:'샘플 개발자 계정',packageName:'com.example.moonhabit',projectId:'preview-project',projectName:'moon-habit',linkedAt:iso(stamp),problem:null},
    {accountId:'preview-account',developerId:'1000000000000000000',accountName:'샘플 개발자 계정',packageName:'com.example.quietnotes',projectId:'preview-project-2',projectName:'quiet-notes',linkedAt:iso(stamp),problem:null}];

  const lookup=(id,archived=false)=>{
    const value=state.runs.find(run=>run.id===id)||(archived?state.archivedRuns.find(run=>run.id===id):null);
    if(!value)throw Error('미리보기 실행을 찾을 수 없습니다.');
    return value;
  };
  const changed=value=>{state.revision++;return value;};
  const replace=value=>{state.runs[state.runs.findIndex(run=>run.id===value.id)]=value;return changed(value);};
  const snapshot=input=>{
    const view=input.view??'full';
    if(view==='full')return state;
    if(view!=='summary')throw Error('지원되지 않는 미리보기 조회 형식입니다.');
    return {...state,...compactState(state)};
  };
  const todaySnapshot=input=>{
    const requestedDate=input.date??date,previous=previousDay(requestedDate);
    const offset=input.noteOffset??0,limit=input.noteLimit??today.notes.length;
    if(!Number.isSafeInteger(offset)||offset<0||
      (input.noteLimit!==undefined&&(!Number.isSafeInteger(limit)||limit<1||limit>100)))throw Error('인계 목록의 시작 위치는 0 이상, 페이지 크기는 1–100 정수여야 합니다.');
    const selected=today.notes.slice(offset,offset+limit),events=[...today.todayEvents,...today.yesterdayEvents];
    return {...today,date:requestedDate,yesterdayDate:previous,notes:selected,
      notesPage:{offset,limit,total:today.notes.length,hasMore:offset+selected.length<today.notes.length},
      todayEvents:events.filter(event=>event.day===requestedDate),yesterdayEvents:events.filter(event=>event.day===previous),
      worklogs:today.worklogs.filter(log=>[requestedDate,previous].includes(log.day)),
      lastActiveDay:[...new Set(events.map(event=>event.day))].sort().reverse().find(day=>day<requestedDate)??null,
      sessions:input.workspaceId?today.sessions.filter(session=>session.workspaceId===input.workspaceId):today.sessions};
  };
  const scenarioBase=clone(sample);
  // Drive the same engine states the panel receives from Orca, with synthetic reports only.
  function scenario(name) {
    let run=clone(scenarioBase),eventAt=liveAt-48000;
    const start=(id,phase,nonce)=>{
      eventAt+=3000;
      run=claimNode(run,id,{phase,nonce,now:eventAt});
      run=recordLaunch(run,id,{nonce,terminalId:'preview-'+nonce,workspaceId:run.workspaceId,now:eventAt});
      run.jobs.push({nodeId:id,nonce,terminalId:'preview-'+nonce,state:'running',promptSeen:true});
    };
    const report=(nodeId,outcome,summary)=>{
      const {nonce,phase}=run.nodes.find(node=>node.id===nodeId).active;
      eventAt+=3000;
      run=applyReport(run,nodeId,{runId:run.id,nodeId,nonce,phase,outcome,summary,
        evidence:[{kind:'note',text:'미리보기 전용 근거'}]},{now:eventAt});
    };
    if(name==='idle') {
      run=cancelRun(run,{now:liveAt});
    } else if(name!=='work') {
      report('build','passed','구현 결과와 빌드 근거를 검토자에게 넘겼습니다.');
      if(name!=='queued')start('build','review','build-review');
      if(name==='return') {
        report('build','failed','저장 실패 후 재시도 경로를 추가해 주세요.');
        start('build','work','build-repair');
      }
      if(name==='qa') {
        report('build','passed','구현 검토를 통과했습니다.');
        start('test','work','test-work');
        report('test','passed','재시작 복원 테스트를 검토자에게 넘겼습니다.');
        start('test','review','test-review');
        report('test','failed','앱 재시작 시 마지막 저장 값이 복원되지 않습니다.');
        start('build','work','qa-repair');
      }
    }
    return replace(run);
  }
  const queueRpc=createPreviewQueue({projects}); // 실행 큐 sample (tools/previewqueue.mjs)
  const dispatch=async(name,input)=>{
    if(name.startsWith('queue.'))return queueRpc(name,input);
    if(name==='preview.scenario') {
      if(!['work','queued','review','return','qa','idle'].includes(input.scenario))throw Error('지원되지 않는 미리보기 상태입니다.');
      return scenario(input.scenario);
    }
    if(name==='preview.pass'){ // a stage passes now with a new completedAt, as a review verdict would (supply-line handoff check)
      const run=clone(lookup(input.runId)),node=run.nodes.find(item=>item.id===input.nodeId);if(!node)throw Error('미리보기 단계를 찾을 수 없습니다.');
      Object.assign(node,{status:'passed',completedAt:new Date().toISOString(),active:null});run.jobs=(run.jobs??[]).filter(job=>job.nodeId!==node.id);
      if(!input.startId)return replace(run);
      const nonce='preview-start-'+input.startId,started=claimNode(run,input.startId,{phase:'work',nonce,now:Date.now()}); // the runtime starts the next stage in the same push
      started.jobs.push({nodeId:input.startId,nonce,state:'launching',agent:'codex',phase:'work',attempt:1,startedAt:new Date().toISOString()});return replace(started);
    }
    if(name==='state.get')return snapshot(input);
    if(name==='workspace.agents')return state.agents;
    if(name==='workspace.live')return state.workspaces;
    if(name==='runs.get')return lookup(input.runId,true);
    if(name==='focus.snapshot')return focus.snapshot();
    if(name==='focus.update')return focus.update(input);
    if(name==='today.snapshot')return todaySnapshot(input);
    if(name==='play.list')return {version:1,protection:{status:'os-keyring'},accounts,links};
    if(name==='play.link.save'){const project=projects.find(row=>row.id===input.projectId);if(!project)throw Error('프로젝트를 선택하세요.');
      links=[...links.filter(row=>!(row.accountId===input.accountId&&row.packageName===input.packageName)),{...input,developerId:'1000000000000000000',accountName:'샘플 개발자 계정',projectName:project.name,linkedAt:iso(tick()),problem:null}];return links.at(-1);}
    if(name==='play.link.remove'){links=links.filter(row=>!(row.accountId===input.accountId&&row.packageName===input.packageName));return {removed:true};}
    if(name==='play.internalCheck')return {...input,state:'no_build',observed:[11],observedAt:iso(stamp-86400000),stale:true,text:'미리보기 · Neon 실행에 기록된 내부 테스트 빌드가 없습니다. internal 트랙 관측값만 표시합니다.'};
    if(name==='play.action.start'){
      const app=accounts[0].apps.find(row=>row.packageName===input.packageName);
      if(app?.status==='rejected'&&!['policy'].includes(input.action)&&!String(input.rejectionReason??'').trim())throw Error('승인되지 않은 릴리스가 있습니다. 실제 반려 사유 없이 자동으로 고치지 않습니다.');
      const link=links.find(row=>row.packageName===input.packageName);
      return dispatch('runs.create',{template:'improve',kind:input.action,projectId:link.projectId,goal:'미리보기 · '+input.action+' · '+input.packageName});
    }
    if(name==='play.submissionAccounts')return accounts.map(({id,name,developerId})=>({id,name,developerId}));
    if(name==='artifacts.read')return previewArtifact(input.path);
    // 다른 PC용 기록 내보내기: the first press asks, as when gh cannot read the repository's visibility; nothing is written.
    if(name==='history.export'){if(!input.confirmUnknownVisibility)throw Error('[confirmation_required] 내보낼 폴더가 있는 Git 저장소의 공개 여부를 확인하지 못했습니다(origin: gh가 설치돼 있지 않습니다). 비공개임을 직접 확인했다면 확인하고 다시 내보내세요. (미리보기)');
      return {folder:'/example/Sync/neon-history',exportedAt:iso(tick()),visibility:'unknown',exported:(input.runIds??[]).map(runId=>({runId,thumbnails:1})),skipped:[]};}
    if(name==='jobs.releaseUncertain'){const run=lookup(input.runId),job=run.jobs.find(item=>item.nonce===input.nonce);if(!job||!input.confirmed)throw Error('확인한 뒤에만 해제합니다.');
      Object.assign(job,{state:'released',released:{by:input.by,at:iso(tick())}});run.stopFailures=(run.stopFailures??[]).filter(item=>item.code!=='uncertain');return changed(run);}
    // Synthetic disk use (no file system read): receipt folders by kind and one live build output.
    if(name==='runs.disk'){const root='/example/.toris-neon/runs/'+input.runId,job=(dir,kind,bytes)=>({nodeId:dir.split('/')[0],path:root+'/'+dir,kind,bytes,files:3,truncated:false});
      const jobs=[job('research/1-review-a','referenced',48_000),job('build/1-work-b','candidate',2_400_000),job('build/2-work-c','live',96_000)];
      return {runId:input.runId,at:iso(stamp),receipts:{path:root,exists:true,bytes:2_544_000,files:9,truncated:false,jobs},
        builds:[{relative:'build',path:'/example/moon-habit/build',kind:'live',bytes:182_000_000,files:4200,truncated:false},{relative:'.dart_tool',path:'/example/moon-habit/.dart_tool',kind:'live',bytes:61_000_000,files:900,truncated:false}],
        buildsNote:null,candidates:{count:1,bytes:2_400_000}};}
    // Synthetic preflight facts (no host probe): a Flutter app missing the Android SDK, debug-signed, no Play account.
    if(name==='runs.preflight')return {runId:input.runId,at:iso(stamp),...classifyStages(lookup(input.runId,true),{repository:{state:'ok'},
      stack:{stacks:['flutter'],label:'Flutter/Dart',source:'files'},tools:{conclusive:true,flutter:'/example/flutter/bin/flutter',jdk:'/example/jdk',androidSdk:null,fastlane:null,bundletool:null},
      project:{signing:'debug'},play:{linked:false,accounts:0}})};
    if(name==='runs.create') {
      const template=input.fromDiagnosis?'improve':input.template??'new-app',kind=input.fromDiagnosis?'bugfix':input.kind;
      const run=createRun({goal:input.goal??'미리보기 진단',projectId:input.projectId??'preview-project-5',nodes:templateGraph(template,{kind,...input.options}),id:'preview-created-'+(++sequence),now:tick()});
      if(template!=='new-app')Object.assign(run,{template,parentRunId:input.parentRunId??input.fromDiagnosis?.runId,improvement:{kind,options:input.options??{},projectName:input.projectId,playLink:null}});
      run.jobs=[];state.runs.unshift(run);return changed(run);
    }
    if(name==='runs.pause')return replace(pauseRun(lookup(input.runId),{now:tick()}));
    if(name==='runs.resume')return replace(resumeRun(lookup(input.runId),{now:tick()}));
    if(name==='runs.cancel')return replace(cancelRun(lookup(input.runId),{now:tick()}));
    if(name==='runs.start'){
      const run=lookup(input.runId),workspace=workspaces.find(row=>row.projectId===run.projectId)??workspaces[0];
      run.workspaceId=workspace.id;run.workspacePath=workspace.path;
      run.started=true;run.updatedAt=iso(tick());return changed(run);
    }
    if(name==='runs.refresh')return lookup(input.runId);
    if(name==='runs.updateAssignments'){
      const run=lookup(input.runId);
      for(const [id,value]of Object.entries(input.assignments??{})){
        const node=run.nodes.find(entry=>entry.id===id);
        if(node)Object.assign(node,value);
      }
      run.updatedAt=iso(tick());return changed(run);
    }
    if(name==='runs.archive'){
      const run=lookup(input.runId);
      if(!['cancelled','completed'].includes(run.status))throw Error('완료하거나 취소한 미리보기 실행만 보관할 수 있습니다.');
      const archivedRun={...run,archivedAt:iso(tick())};
      state.runs=state.runs.filter(entry=>entry.id!==run.id);state.archivedRuns.push(archivedRun);
      return changed({archived:true,runId:run.id,archivedRun});
    }
    if(name==='today.save'){
      const workspace=workspaces.find(row=>row.id===input.workspaceId);
      if(!workspace||!String(input.state??'').trim()||!String(input.next??'').trim())throw Error('작업 공간, 진행 내용과 다음 행동을 입력하세요.');
      const at=iso(tick()),value={id:'preview-note-saved-'+(++sequence),workspaceId:workspace.id,projectName:workspace.project,
        state:String(input.state).slice(0,4000),next:String(input.next).slice(0,4000),why:String(input.why??'').slice(0,4000),
        hold:String(input.hold??'').slice(0,4000),verified:String(input.verified??'').slice(0,4000),at,day:date,verificationFreshness:'unknown'};
      today.notes=[value,...today.notes.filter(note=>note.workspaceId!==workspace.id)];
      today.todayEvents.unshift({id:'preview-handoff-'+sequence,at,day:date,type:'handoff.saved',summary:value.state,next:value.next,projectName:value.projectName,workspaceId:workspace.id});
      return value;
    }
    if(name==='appstore.list')return {accounts:previewAppStore};
    if(name==='appstore.releaseApps')return previewAppStore[0].apps.map(app=>{const ios=app.releases.find(item=>item.platform==='IOS');return {accountId:'preview-appstore',accountName:'샘플 개발자',bundleId:app.bundleId,name:app.name,releaseKind:ios?.live?'update':'new',liveVersion:ios?.live??null};});
    if(name==='appstore.check')return {...previewAppStore[0],checkedAt:new Date().toISOString()};
    if(name.startsWith('appstore.account.'))throw Error('미리보기에서는 실제 계정과 키를 저장하지 않습니다.');
    if(name==='play.check')return accounts.find(account=>account.id===input.accountId);
    if(name.startsWith('play.account.'))throw Error('미리보기에서는 실제 계정과 키를 저장하지 않습니다.');
    return {preview:true};
  };
  return {rpc:async(name,input={})=>clone(await dispatch(name,input)),dispose:focus.dispose,
    compact:()=>clone(compactState(state)),revision:()=>state.revision};
}

const previewIosApp=(id,name,...versions)=>({id,name,bundleId:'com.example.app'+id,versions:versions.map(([version,state,platform='IOS'])=>({version,state,platform}))});
const previewBuild=(version,build,state)=>({version,build,platform:'IOS',state,uploadedAt:'2026-11-17T03:00:00.000Z',expiresAt:'2027-02-15T03:00:00.000Z'});
const previewBuilds={1:[previewBuild('1.2.0','12','IN_BETA_TESTING'),previewBuild('1.2.0','11','EXTERNAL_WAITING_FOR_BETA_REVIEW')],3:[previewBuild('1.0.0','3','READY_FOR_BETA_TESTING')],4:[previewBuild('1.0.0','1','PROCESSING')]};
const previewAppStore=[{id:'preview-appstore',name:'샘플 개발자',keyId:'SAMPLE1234',issuerId:'',checkedAt:'2026-11-19T05:00:00.000Z',error:null,apps:[
  previewIosApp('1','달빛 습관',['1.2.0','IN_REVIEW'],['1.1.0','READY_FOR_DISTRIBUTION']),previewIosApp('2','고요 메모',['2.0.0','REJECTED'],['1.9.0','READY_FOR_DISTRIBUTION']),
  previewIosApp('3','한입 레시피',['1.0.0','PENDING_DEVELOPER_RELEASE']),previewIosApp('4','오후 산책',['1.0.0','PREPARE_FOR_SUBMISSION']),previewIosApp('5','별빛 독서',['3.1.0','READY_FOR_DISTRIBUTION'],['1.0.0','READY_FOR_DISTRIBUTION','MAC_OS'])]
  .map(app=>({...app,statuses:appStatuses(app.versions),releases:appReleases(app.versions),builds:previewBuilds[app.id]??[]}))}];
// A synthetic phone screen, drawn here so the preview never reads a real file.
function previewPng(variant) {
  const width=180,height=320,rows=[];
  for(let y=0;y<height;y++){
    const row=[0];
    for(let x=0;x<width;x++){
      let color=[24,28,36];
      if(y<44)color=variant==='mockup'?[70,60,110]:[46,125,92];
      else if(y>60&&(y-60)%52<40&&x>12&&x<168)color=(y-60)/52<1&&variant!=='mockup'?[64,160,120]:[44,50,62];
      if(variant==='mockup'&&(x+y)%23===0)color=[120,110,170];
      row.push(...color);
    }
    rows.push(Buffer.from(row));
  }
  const chunk=(type,data)=>{const head=Buffer.alloc(8);head.writeUInt32BE(data.length);head.write(type,4);const crc=Buffer.alloc(4);crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type),data])));return Buffer.concat([head,data,crc]);};
  const header=Buffer.alloc(13);header.writeUInt32BE(width);header.writeUInt32BE(height,4);header.set([8,2,0,0,0],8);
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',header),chunk('IDAT',deflateSync(Buffer.concat(rows))),chunk('IEND',Buffer.alloc(0))]);
}
function previewArtifact(file) {
  if(/mock-settings/.test(file))return {kind:'changed',size:2048,text:'변경됨: 보고서를 받은 뒤 이 파일이 바뀌어 내용을 표시하지 않습니다 (접수 sha256 9e1c9e1c9e1c, 현재 0b7d0b7d0b7d). 미리보기 자료입니다.'};
  if(/\.png$/.test(file)){const data=previewPng(/mock/.test(file)?'mockup':'screenshot');return {kind:'image',mime:'image/png',size:data.length,data:data.toString('base64')};}
  return {kind:'text',size:2048,text:'> Task :app:testDebugUnitTest\nNotificationSchedulerTest > schedulesOnce PASSED\nBUILD SUCCESSFUL in 41s (미리보기 로그)',truncated:false};
}
// Synthetic token ledger (src/usage.mjs shape): sample numbers only, not measured usage.
function previewUsage(run,liveAt) {
  const tokens={research:[182000,64000],brief:[96000,41000],architecture:[221000,88000],design:[164000,72000],assets:[58000,30000]};
  const session=(nodeId,phase,attempt,agent,latest)=>({agent,sessionId:'preview-'+nodeId+'-'+phase+'-'+attempt,hostId:'local',baseline:0,latest,observedAt:iso(liveAt-30000),
    owners:[{nonce:'preview-'+nodeId+'-'+phase+'-'+attempt,nodeId,phase,attempt,startedAt:iso(liveAt-3600000)}]});
  const sessions=Object.entries(tokens).flatMap(([nodeId,[work,review]])=>[session(nodeId,'work',1,run.nodes.find(node=>node.id===nodeId).agent,work),session(nodeId,'review',1,'claude',review)]);
  sessions.push(session('architecture','work',2,'codex',47000),session('build','work',1,'codex',312000));
  return {source:'ok',checkedAt:iso(liveAt-30000),sessions,unmapped:[{nonce:'preview-nonce',nodeId:'build'}]};
}

function improvementSample(stamp) {
  const run=createRun({id:'preview-improve',goal:'초록 물주기 · 같은 알림이 두 번 울리는 문제 고치기',projectId:'preview-project-5',now:stamp-7200000,nodes:templateGraph('improve',{kind:'bugfix'})});
  Object.assign(run,{template:'improve',started:true,status:'completed',workspaceId:'preview-workspace-5',workspacePath:'/example/green-water',jobs:[],
    improvement:{kind:'bugfix',options:{design:false,payments:false},projectName:'green-water',playLink:null}});
  for(const node of run.nodes){node.agent='codex';node.reviewer='claude';fillPassed(node,stamp-3600000,'preview/improve');}
  const dir='/example/receipts/preview-improve/build/1-work-n';
  Object.assign(run.nodes.find(node=>node.id==='build').report,{summary:'알림 예약 중복을 없앴습니다. (미리보기 자료)',
    changes:['앱 재시작 때 NotificationScheduler가 이미 예약된 알림을 다시 예약하지 않습니다.','알림 ID를 식물 ID에서 만들도록 바꿨습니다.'],
    criteria:[{criterion:'같은 시각에 알림이 한 번만 울린다',met:true,evidence:'NotificationSchedulerTest.schedulesOnce'},{criterion:'기존 사용자의 알림 설정이 유지된다',met:true,evidence:'업그레이드 테스트'},{criterion:'Android 9 실기기에서 확인',met:false}],
    beforeAfter:[{label:'재시작 후 예약된 알림 수',before:'2',after:'1'},{label:'단위 테스트',before:'41개',after:'43개'}],
    notVerified:['Android 9 실기기에서의 알림 표시'],
    evidence:[{kind:'command',command:'./gradlew testDebugUnitTest',exitCode:0},{kind:'command',command:'./gradlew testDebugUnitTest (수정 전)',exitCode:1,role:'history'},
      {kind:'artifact',path:dir+'/after.png',label:'screenshot'},{kind:'artifact',path:dir+'/mock-settings.png',label:'mockup'},{kind:'artifact',path:dir+'/build.log'}]});
  return run;
}
/** A playable balanced run (src/scope.mjs, src/profile.mjs): design fell back to claude, build fanned out, time and tokens per stage (src/costs.mjs). */
function speedSample(stamp) {
  const nodes=profileAssignments(scopedGraph(templateGraph('new-app'),'playable'),'balanced');
  const run=createRun({id:'preview-speed',goal:'카드 대결 게임 · 첫 플레이 가능한 싱글 버전',projectId:'preview-project-10',now:stamp-12600000,nodes});
  Object.assign(run,{scope:'playable',profile:'balanced',started:true,status:'completed',workspaceId:'preview-workspace-10',workspacePath:'/example/focus-timer'});
  const plan=[['research',0,12,14,20],['brief',20,33,34,41],['architecture',41,58,59,66],['design',96,118,119,126],['assets',126,150,151,160],['build',160,214,215,229],['test',229,251,252,261]];
  run.jobs=[{nodeId:'design',phase:'work',agent:'codex',nonce:'preview-speed-design-0',startedAt:iso(stamp-12600000+41*60000),state:'awaiting-report',promptSeen:false,lastAgentEventAt:stamp-12600000+43*60000,blocker:{kind:'hook-review',agent:'codex'}}];
  for(const [id,start,end,reviewStart,reviewEnd] of plan) {
    const node=run.nodes.find(item=>item.id===id);
    fillPassed(node,stamp-12600000+reviewEnd*60000,'preview/speed');
    node.completedAt=iso(stamp-12600000+reviewEnd*60000);
    run.jobs.push({nodeId:id,phase:'work',agent:node.agent,nonce:'preview-speed-'+id+'-w',startedAt:iso(stamp-12600000+start*60000),completedAt:iso(stamp-12600000+end*60000),state:'complete',promptSeen:true,outcome:'passed'},
      {nodeId:id,phase:'review',agent:node.reviewer,nonce:'preview-speed-'+id+'-r',startedAt:iso(stamp-12600000+reviewStart*60000),completedAt:iso(stamp-12600000+reviewEnd*60000),state:'complete',promptSeen:true,outcome:'passed'});
  }
  const reason='codex가 시작 화면의 "Hooks need review"에서 멈춰 작업 지시를 실행하지 않았습니다. (미리보기 자료)';
  for(const id of ['design','assets'])Object.assign(run.nodes.find(node=>node.id===id),{agent:'claude',original:{agent:'codex'},fallback:{from:'codex',to:'claude',at:iso(stamp-12600000+43*60000),reason}});
  run.fallbacks=[{agent:'codex',to:'claude',at:iso(stamp-12600000+43*60000),reason,stages:['design','assets']}];
  Object.assign(run.nodes.find(node=>node.id==='build').report,{summary:'싱글 대결 한 판을 끝까지 할 수 있습니다. (미리보기 자료)',changes:['카드 규칙 엔진과 대결 화면을 구현했습니다.'],
    criteria:[{criterion:'한 판을 끝까지 진행할 수 있다',met:true,evidence:'flutter test test/match_test.dart'}],
    parallel:{modules:[{name:'카드 규칙 엔진',by:'subagent'},{name:'점수 계산',by:'subagent',model:'claude-sonnet-5-5'},{name:'대결 화면',by:'subagent'},{name:'통합·상태 연결',by:'main'}],ranInParallel:['카드 규칙 엔진','점수 계산','대결 화면'],note:'엔진·점수·화면은 파일이 겹치지 않아 나눔'}});
  const tokens={research:[96000,38000],brief:[71000,29000],architecture:[188000,61000],design:[142000,40000],assets:[121000,35000],build:[1340000,210000],test:[402000,96000]};
  const session=(nodeId,phase,latest)=>({agent:'claude',sessionId:'preview-speed-'+nodeId+'-'+phase,hostId:'local',baseline:0,latest,observedAt:iso(stamp-60000),
    owners:[{nonce:'preview-speed-'+nodeId+'-'+phase[0],nodeId,phase,attempt:1,startedAt:iso(stamp-12600000)}]});
  run.usage={source:'ok',checkedAt:iso(stamp-60000),unmapped:[],sessions:Object.entries(tokens).flatMap(([id,[work,review]])=>[session(id,'work',work),session(id,'review',review)])};
  return run;
}
/** A cancel the store could not save yet, on a run whose agent session a follow-up took over (review H-1, H-3). */
function unsavedCancelSample(stamp) {
  const run=createRun({id:'preview-cancel-unsaved',goal:'구름 날씨 · 위젯 새로고침 오류 고치기',projectId:'preview-project-13',now:stamp-5400000,nodes:templateGraph('improve',{kind:'bugfix'})});
  Object.assign(run,{template:'improve',started:true,workspaceId:'preview-workspace-13',workspacePath:'/example/cloud-weather',jobs:[],
    improvement:{kind:'bugfix',options:{design:false,payments:false},projectName:'cloud-weather',playLink:null}});
  const owner={nonce:'preview-cancel-build',nodeId:'build',phase:'work',attempt:1,startedAt:iso(stamp-3600000)};
  run.usage={source:'ok',checkedAt:iso(stamp-60000),unmapped:[],sessions:[{agent:'codex',sessionId:'preview-cancel-session',hostId:'local',baseline:0,latest:150000,cap:100000,
    handedOver:{runId:'preview-follow-up',at:iso(stamp-1800000)},observedAt:iso(stamp-60000),owners:[owner]}]};
  const cancelled=cancelRun(run,{now:stamp-120000,reason:'사용자가 실행을 취소했습니다.'});
  const message='취소를 아직 저장하지 못했습니다. 새 단계는 배정하지 않습니다. 다시 시작돼도 취소가 지켜지도록 저장되기 전에는 에이전트 터미널을 닫지 않으며, 저장되면 자동으로 닫습니다.';
  // A launch Orca never answered (no terminal id): its slot stays held until a person releases it (src/slotrelease.mjs).
  cancelled.jobs=[{nonce:'preview-cancel-launch',nodeId:'test',phase:'work',agent:'codex',attempt:1,state:'uncertain',terminalId:null,startedAt:iso(stamp-900000)}];
  return {...cancelled,cancelUnsaved:true,stopFailures:[{terminalId:null,code:'unsaved',message},{terminalId:null,code:'uncertain',message:'응답이 없는 실행 요청이 있습니다. Orca에서 해당 실행을 확인하세요.'}]};
}
/** Design, performance and release improvements with their kind proof (src/kinds.mjs) for the run card. */
function kindSamples(stamp) {
  const make=(id,kind,goal,projectIndex,reports)=>{
    const run=createRun({id,goal,projectId:'preview-project-'+projectIndex,now:stamp-3000000,nodes:templateGraph('improve',{kind})});
    Object.assign(run,{template:'improve',started:true,status:'completed',workspaceId:'preview-workspace-'+projectIndex,workspacePath:'/example/'+projectsSample[projectIndex-1][0],jobs:[],
      improvement:{kind,options:{design:false,payments:false},projectName:projectsSample[projectIndex-1][0],playLink:null}});
    for(const node of run.nodes){node.agent='codex';node.reviewer='claude';fillPassed(node,stamp-1800000,'preview/'+id);Object.assign(node.report,reports[node.id]??{});}
    return run;
  };
  const shot={device:'Pixel 7 에뮬레이터 · Android 14',size:'1080x2400 · 글꼴 100%',language:'ko-KR',data:'샘플 메모 12개'};
  const design=make('preview-design','design','고요 메모 · 설정 화면 대비 개선',2,{design:{comparison:{before:shot}},test:{comparison:{after:{...shot,language:'en-US'}}}});
  const timing=(values)=>({scenario:'콜드 스타트 → 메모 목록 표시',environment:'Pixel 6 · release · 메모 500개',samples:values.length,metrics:[{name:'첫 화면 표시',unit:'ms',better:'lower',values}]});
  const performance=make('preview-performance','performance','고요 메모 · 첫 실행 3초 줄이기',2,{measure:{measurement:timing([3400,3350,3420,3380,3410])},test:{measurement:timing([1210,1190,1250,1220,1200])}});
  Object.assign(performance,{parentRunId:'preview-diagnose'});
  performance.jobs.push({nodeId:'build',phase:'work',nonce:'preview-performance-build',state:'completed',parentEvidence:{items:[
    {nodeId:'identity',title:'앱 정체성 확인',freshness:'fresh'},{nodeId:'diagnose',title:'진단·개선 후보',freshness:'stale'}]}});
  const release=make('preview-release','release','초록 물주기 · 1.4.0 업데이트 출시',5,{internal:{releaseLink:{commit:'4f2a9c1e7b3d5a6c8e9f0a1b2c3d4e5f6a7b8c9d',artifact:'app/build/outputs/bundle/release/app-release.aab',
    sha256:'9e1c'.repeat(16),packageName:'com.example.greenwater',track:'internal',versionCode:'44',
    binary:{format:'aab',sha256:'9e1c'.repeat(16),packageName:'com.example.greenwater',versionCode:'44',signingCertSha256:'5d3a'.repeat(16),artifact:'app/build/outputs/bundle/release/app-release.aab',checkedAt:iso(stamp-2100000)}}}});
  release.improvement.lastVerified={runId:'preview-improve',commit:'1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b',at:iso(stamp-7200000)};
  for(const id of ['release'])Object.assign(release.nodes.find(node=>node.id===id),{status:'awaiting-approval',report:null,review:null});
  release.status='blocked';
  release.nodes.find(node=>node.id==='internal').approval={at:iso(stamp-2000000),note:'내부 테스트 제출 승인 (미리보기)',
    submission:{accountId:'preview-account',developerId:'1000000000000000000',packageName:'com.example.greenwater',track:'internal',versionCode:'45'}};
  const ios=make('preview-ios','ios','달빛 습관 · iOS 1.2.0 업데이트 출시',1,{internal:{releaseLink:{commit:'7c1d9e2f4a6b8c0d1e2f3a4b5c6d7e8f9a0b1c2d',artifact:'build/ios/ipa/moon_habit.ipa',packageName:'com.example.app1',track:'testflight',versionName:'1.2.0',versionCode:'12',
    binary:{format:'ipa',sha256:'7b2e'.repeat(16),packageName:'com.example.app1',versionName:'1.2.0',versionCode:'12',signingCertSha256:null,artifact:'build/ios/ipa/moon_habit.ipa',checkedAt:iso(stamp-2100000)}}}});
  const app={accountId:'preview-appstore',accountName:'샘플 개발자',appId:'1',appName:'달빛 습관',releaseKind:'update',liveVersion:'1.1.0'};
  ios.improvement.appStoreLink={...app,bundleId:'com.example.app1',current:null,observedAt:iso(stamp-7200000)};
  Object.assign(ios.nodes.find(node=>node.id==='release'),{status:'awaiting-approval',report:null,review:null});
  ios.status='blocked';
  ios.nodes.find(node=>node.id==='internal').approval={at:iso(stamp-2000000),note:'TestFlight 업로드 승인 (미리보기)',submission:{store:'appstore',...app,packageName:'com.example.app1',track:'testflight',versionName:'1.2.0',versionCode:'12'}};
  return [design,performance,release,ios];
}
function diagnosisSample(stamp) {
  const run=createRun({id:'preview-diagnose',goal:'고요 메모 진단: 근거 있는 개선 후보 찾기',projectId:'preview-project-2',now:stamp-5400000,nodes:templateGraph('diagnose')});
  Object.assign(run,{template:'diagnose',started:true,status:'completed',workspaceId:'preview-workspace-2',workspacePath:'/example/quiet-notes',jobs:[],
    improvement:{kind:null,options:{},projectName:'quiet-notes',playLink:null}});
  for(const node of run.nodes){node.agent='claude';node.reviewer='codex';fillPassed(node,stamp-1800000,'preview/diagnose');}
  run.nodes.find(node=>node.id==='diagnose').report.candidates=[
    {kind:'performance',title:'첫 실행이 3초 넘게 걸림',problem:'메모 전체를 시작 시점에 읽습니다.',evidence:'콜드 스타트 3.4초 (Pixel 6, 5회 평균)',impact:'첫 화면 이탈',scope:'MemoRepository 초기 로딩',verify:'같은 기기에서 콜드 스타트 재측정'},
    {kind:'bugfix',title:'긴 메모 저장 시 마지막 줄 유실',problem:'4,000자 이상에서 잘립니다.',evidence:'재현 테스트 실패 로그',impact:'사용자 데이터 손실',scope:'MemoEditor 저장 경로',verify:'4,000자 메모 저장 후 재열기 테스트'},
    {kind:'design',title:'다크 모드 대비 부족',problem:'본문 대비 3.1:1',evidence:'대비 측정 스크린샷',impact:'읽기 어려움',scope:'테마 색상',verify:'대비 4.5:1 이상 측정'}];
  return run;
}

// A diagnosis written before candidates were required: they live only in verification.md.
function unstructuredDiagnosisSample(stamp) {
  const run=diagnosisSample(stamp);
  Object.assign(run,{updatedAt:iso(stamp-60000),id:'preview-diagnose-unstructured',goal:'달빛 습관 진단: 후보가 보고서에만 남은 이전 진단',projectId:'preview-project',workspacePath:'/example/moon-habit',improvement:{...run.improvement,projectName:'moon-habit'}});
  const report=run.nodes.find(node=>node.id==='diagnose').report;
  delete report.candidates;
  report.summary='개선 후보 5개를 verification.md에 정리했다: 1) 출시 안전망 복구 2) 현장 오류 관측 3) debug 빌드의 서명 의존 제거 4) SDK 갱신 5) 서버 용량.';
  return run;
}

const banner='<div style="background:#312642;color:#e4d5ff;font:11px system-ui;padding:7px 14px;text-align:center" role="note">UI 개발 미리보기 · 샘플 데이터 · 실제 에이전트와 Play API는 실행하지 않습니다.</div>';
const bridge=`(()=>{
  const listeners=new Map();let eventRevision=0;
  const notify=async()=>{
    const response=await fetch('/__state');if(!response.ok)return;
    const state=await response.json();if(state.revision<=eventRevision)return;
    eventRevision=state.revision;
    for(const listener of listeners.get('state.changed')??[])queueMicrotask(()=>listener(structuredClone(state)));
  };
  window.orca={plugin:{
    request:async(name,input)=>{
      const response=await fetch('/rpc',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name,input})});
      const body=await response.json();if(!response.ok)throw Error(body.error);
      if(response.headers.get('X-Preview-State-Changed')==='1')void notify().catch(()=>{});
      return body;
    },
    on:(name,listener)=>{
      if(!listeners.has(name))listeners.set(name,new Set());
      listeners.get(name).add(listener);return {dispose(){listeners.get(name)?.delete(listener);}};
    }
  },shell:{openExternal:async()=>({opened:false})}};
})();`;

// panel/pixel: an allowlist of the shipped atlas files, never an arbitrary path.
const PIXEL_ASSETS=new Set(['/pixel/sprites.css','/pixel/demo.html','/pixel/marks.png','/pixel/flow.css','/pixel/flow-marks.png',...['plan','arch','design','build','money','qa','ship','other'].map(team=>'/pixel/crew-'+team+'.png')]);
function servePreview() {
  const root=fileURLToPath(new URL('../',import.meta.url)),model=createPreviewModel({ liveAt: Date.now() });
  const server=http.createServer(async(req,res)=>{
    try {
      const {pathname,searchParams}=new URL(req.url,'http://localhost');
      res.setHeader('Cache-Control','no-store');
      if(req.method==='POST'&&pathname==='/__stop'){res.end('stopped');server.close();return;}
      if(req.method==='GET'&&pathname==='/__state'){
        res.setHeader('Content-Type','application/json');res.end(JSON.stringify(model.compact()));return;
      }
      if(req.method==='POST'&&pathname==='/rpc'){
        let body='';for await(const chunk of req){body+=chunk;if(body.length>100000)throw Error('Request too large');}
        const input=JSON.parse(body),before=model.revision(),result=await model.rpc(input.name,input.input??{});
        res.setHeader('Content-Type','application/json');
        res.setHeader('X-Preview-State-Changed',model.revision()>before?'1':'0');
        res.end(JSON.stringify(result));return;
      }
      if(req.method!=='GET'){res.writeHead(405);res.end();return;}
      // The panel's own files only: index.html, flat panel/*.css|*.mjs names, and the named pixel assets.
      const file=pathname==='/'?'panel/index.html':/^\/[\w-]+\.(css|mjs)$/.test(pathname)?'panel'+pathname:PIXEL_ASSETS.has(pathname)?'panel'+pathname:null;
      if(!file){res.writeHead(404);res.end('Not found');return;}
      if(pathname.endsWith('.png')){res.setHeader('Content-Type','image/png');res.end(await fs.readFile(path.join(root,file)));return;}
      let content;
      try{content=await fs.readFile(path.join(root,file),'utf8');}
      catch(error){if(error.code!=='ENOENT')throw error;res.writeHead(404);res.end('Not found');return;}
      if(pathname==='/') {
        if(searchParams.get('theme')==='light')content=content.replace('<html lang="ko" class="dark">','<html lang="ko" class="light">');
        content=content.replace('<body>','<body>'+banner+'<script>'+bridge+'</script>');
      }
      res.setHeader('Content-Type',pathname.endsWith('.css')?'text/css':pathname.endsWith('.mjs')?'text/javascript':'text/html');res.end(content);
    }catch(error){res.writeHead(400,{'Content-Type':'application/json'});res.end(JSON.stringify({error:error.message}));}
  });
  server.listen(0,'127.0.0.1',()=>{
    const details={url:'http://127.0.0.1:'+server.address().port,mode:'synthetic-ui-preview',pid:process.pid};
    if(process.send)process.send(details);else console.log(JSON.stringify(details));
  });
  server.once('close',()=>{void model.dispose();});
  // This development preview is short-lived; no background service is installed.
  setTimeout(()=>server.close(),30*60*1000).unref();
}

// Importing the fixture model must never start a server or spawn a process.
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  if(process.argv.includes('--start')){
    const child=spawn(process.execPath,[fileURLToPath(import.meta.url),'--serve'],{detached:true,stdio:['ignore','ignore','ignore','ipc']});
    const timer=setTimeout(()=>{child.kill();console.error('Preview did not start.');process.exit(1);},8000);
    child.once('message',message=>{clearTimeout(timer);console.log(JSON.stringify(message));child.disconnect();child.unref();});
    child.once('error',error=>{clearTimeout(timer);console.error(error.message);process.exitCode=1;});
  }else servePreview();
}
