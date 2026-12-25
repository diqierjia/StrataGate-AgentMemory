import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

const root = resolve('.')
const reactRoot = resolve(process.env.STRATAGATE_TEST_REACT_ROOT || 'release-candidates/first-login-browser-fixture/node_modules')
const source = readFileSync('src/client.js', 'utf8').replace("exports.name = 'stratagate-dsh'", "exports.__test = { MemoryPage }; exports.name = 'stratagate-dsh'")
const app = await build({ stdin: { resolveDir: root, contents: `
import React from ${JSON.stringify(reactRoot + '/react/index.js')};
import {createRoot} from ${JSON.stringify(reactRoot + '/react-dom/client.js')};
let definition; window.__ModuleLoader__ = { load(value) { definition = value } }; ${source}
const {MemoryPage} = definition.factory(() => React).__test;
const workspaces = { items: [
 {workspaceId:'a',path:'C:/alpha',title:'Alpha',sessionIds:['a1','a2','a3']},
 {workspaceId:'b',path:'C:/beta',title:'Beta',sessionIds:['b1','b2']}
], pinnedSessionIds:['a1','a3','b1'], archivedSessionIds:[] };
const sessions = {byId: {a1:{title:'A1',updatedAt:1}, a2:{title:'A2',updatedAt:8}, a3:{title:'A3',updatedAt:3}, b1:{title:'B1',updatedAt:1}, b2:{title:'B2',updatedAt:4}}};
createRoot(document.getElementById('root')).render(React.createElement(MemoryPage, {useWorkspaces: select=>select(workspaces), useSessions: select=>select(sessions)}));
` }, bundle: true, write: false, platform: 'browser', format: 'iife', define: { 'process.env.NODE_ENV': '"development"' } })
const projects = [
 {projectId:'a',namespace:'dsh:workspace:a',title:'Alpha',sessionIds:['a1','a2','a3'],directories:['C:/alpha']},
 {projectId:'b',namespace:'dsh:workspace:b',title:'Beta',sessionIds:['b1','b2'],directories:['C:/beta']},
]
const requests = []
const server = createServer((req,res) => {
  const url = new URL(req.url, 'http://localhost')
  if (url.pathname === '/') { res.setHeader('content-type','text/html'); res.end('<meta charset="utf-8"><div id="root"></div><script src="/app.js"></script>'); return }
  if (url.pathname === '/app.js') { res.setHeader('content-type','text/javascript'); res.end(app.outputFiles[0].text); return }
  res.setHeader('content-type','application/json')
  if (url.pathname === '/api/stratagate/dashboard') {
    requests.push(url.href)
    const namespace = url.searchParams.get('namespace') || 'dsh:workspace:b'
    const threadId = url.searchParams.get('threadId') || (namespace.endsWith(':a') ? 'a1' : 'b2')
    res.end(JSON.stringify({ namespace, overview: { projectMappingAvailable:true, workspaceProjects:projects, namespaces:projects.map(p=>({namespace:p.namespace})) }, data: { events:[], graph:{nodes:[],edges:[]}, blocks:[], openBlock:null, conversations:[{id:'orphan',label:'历史孤立会话'},{id:'__legacy__',label:'旧会话'}], activeThreadId:threadId, audit:[] } })); return
  }
  res.end('{}')
})
await new Promise(done=>server.listen(0,'127.0.0.1',done))
let browser
try {
 browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true})
 for (const version of ['0.3','0.4']) {
  const page=await browser.newPage()
  const errors=[]; page.on('pageerror',e=>errors.push(e.message))
  await page.addInitScript(() => {
    localStorage.setItem('dsh.sessions.current',JSON.stringify({sessionId:'a2'}))
    localStorage.setItem('dsh.workspace.view.v5',JSON.stringify({orderBy:'manual',sessionOrderByAccount:{a:['a1','a3','a2'],b:['b2','b1']}}))
    const timer=window.setTimeout; window.setTimeout=(fn,ms,...args)=>timer(fn,ms===30000?350:ms,...args)
  })
  await page.goto(`http://127.0.0.1:${server.address().port}`)
  await page.waitForFunction(()=>document.querySelector('select[aria-label="当前工作区"]')?.value==='dsh:workspace:a')
  await page.getByRole('button',{name:'会话记忆',exact:true}).click()
  try { await page.waitForFunction(()=>document.querySelector('select[aria-label="当前对话"]')?.value==='a2', null, { timeout: 5000 }) } catch(e) { console.log('diagnostic', errors, requests.slice(-8), await page.locator('body').innerText()); throw e }
  let options=await page.locator('select[aria-label="当前对话"] option').evaluateAll(nodes=>nodes.map(n=>n.value))
  assert.deepEqual(options,['a1','a3','a2','__legacy__'],version+' manual pinned order and preserved legacy')
  assert.deepEqual(await page.locator('select[aria-label="其他历史会话"] option').evaluateAll(nodes=>nodes.map(n=>n.value)),['','orphan'])
  await page.getByLabel('其他历史会话').selectOption('orphan')
  await page.waitForFunction(()=>document.querySelector('select[aria-label="其他历史会话"]')?.value==='orphan')
  await page.getByLabel('当前对话').selectOption('a2')
  await page.evaluate(()=>localStorage.setItem('dsh.workspace.view.v5',JSON.stringify({groupBy:'flat',orderBy:'manual',sessionOrderByAccount:{__flat_session_order__:['a2','a3','a1','b1','b2']}})))
  await page.waitForFunction(()=>Array.from(document.querySelectorAll('select[aria-label="当前对话"] option')).map(n=>n.value).join(',')==='a3,a1,a2,__legacy__')
  await page.evaluate(()=>localStorage.setItem('dsh.workspace.view.v5',JSON.stringify({orderBy:'updated'})))
  await page.waitForFunction(()=>Array.from(document.querySelectorAll('select[aria-label="当前对话"] option')).map(n=>n.value).join(',')==='a3,a1,a2,__legacy__')
  await page.getByLabel('当前工作区').selectOption('dsh:workspace:b')
  await page.waitForFunction(()=>document.querySelector('select[aria-label="当前对话"]')?.value==='b1')
  await page.waitForTimeout(1300)
  assert.equal(await page.getByLabel('当前工作区').inputValue(),'dsh:workspace:b',version+' manual workspace survives polling')
  assert.equal(await page.getByLabel('当前对话').inputValue(),'b1',version+' fallback')
  await page.setViewportSize({width:480,height:850})
  assert.equal(await page.locator('.sg-memory').evaluate(node=>node.scrollWidth <= node.clientWidth),true,version+' narrow layout overflow')
  assert.deepEqual(errors,[])
  await page.close()
 }
 console.log('PASS host navigation, pinned/manual/updated order and polling (0.3 + 0.4 contracts)')
} finally { if(browser) await browser.close(); await new Promise(done=>server.close(done)) }

