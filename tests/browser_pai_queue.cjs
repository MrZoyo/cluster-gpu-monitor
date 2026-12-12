// Synthetic snapshots only. Native disclosure, keyboard access and background-refresh regression.
const assert = require('node:assert/strict');
const { launch, loadPai, capture } = require('./pai_browser.cjs');

(async () => {
  const browser = await launch();
  try {
    for (const [locale, width] of [['zh', 390], ['en', 1440]]) {
      const page = await browser.newPage({viewport:{width,height:900}}), errors = [];
      page.on('pageerror', e => errors.push(e.message));
      await page.setContent('<main id="view" class="pai-scope" style="max-width:1280px;margin:24px auto;padding:0 12px"></main>');

      await page.evaluate(locale => {
        window.locale = locale;
        window.I18n = {getLocale:()=>window.locale, t:k=>k};
      },locale);
      await loadPai(page, { refresh: true });
      await page.evaluate(() => {
        window.fixture = {now:20000,nodes:[],users:[],quotas:[],workloads:Array.from({length:27},(_,i)=>({
          WorkloadId:'queued-'+i, WorkloadName:i===0?'Example training with a long descriptive workload name':'Example training '+(i+1),
          WorkloadType:'dlc',WorkloadStatus:'Pending',UserName:'Example owner',scheduled:false,
          requested_gpu:8,enqueued_at:1000+i,metrics:[],cards:[],job:{oversold_type:'AcceptQuotaOverSold',specs:[]}
        }))};
        window.renderQueue = soft => {
          const next = document.createElement('main');next.id='view';next.className='pai-scope';
          next.style.cssText=document.querySelector('#view').style.cssText;
          if(soft) next.setAttribute('data-refresh-draft','');
          const banner=PaiUI.queueBanner(PaiUI.prepare(structuredClone(fixture)));
          if(banner) next.appendChild(banner);
          const root=document.querySelector('#view');
          if(soft) LiveDOM.commit(root,next);else root.replaceChildren(...next.childNodes);
        };
        renderQueue(false);
      });
      const queue=page.locator('#paiQueue'),summary=queue.locator('summary');
      assert.equal(await queue.evaluate(n=>n.open),false);
      assert.match(await summary.innerText(),locale==='zh'?/排队中的任务 27 个/:/27 queued workloads/);
      assert.match(await queue.locator('.pai-queue-preview').textContent(),locale==='zh'?/另 25 个/:/25 more/);
      assert(await queue.locator('.pai-queue-preview-more').evaluate(n=>{
        const r=n.getBoundingClientRect(),p=n.parentElement.getBoundingClientRect();
        return Math.ceil(r.width)>=n.scrollWidth&&r.right<=p.right+1&&r.left>=p.left;
      }));
      assert.equal(await queue.locator('.pai-queue-item:visible').count(),0);
      assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
      await capture(page, `queue-${locale}-${width}-closed.png`, true);
      await summary.focus();await page.keyboard.press('Enter');
      assert.equal(await queue.evaluate(n=>n.open),true);
      assert.equal(await queue.locator('.pai-queue-item').count(),27);
      assert.match(await queue.locator('.pai-queue-scroll-hint').innerText(),locale==='zh'?/可滚动.*27 项/:/Scroll.*27 workloads/);
      assert(await queue.locator('.pai-queue-list').evaluate(n=>n.scrollHeight > n.clientHeight));
      await queue.locator('.pai-queue-list').evaluate(n=>n.scrollTop=n.scrollHeight);
      assert(await queue.locator('.pai-queue-list').evaluate(n=>{
        const r=n.getBoundingClientRect(),last=n.lastElementChild.getBoundingClientRect();
        return last.top>=r.top-1&&last.bottom<=r.bottom+1;
      }));
      await queue.locator('.pai-queue-list').evaluate(n=>n.scrollTop=120);
      await page.evaluate(()=>{
        fixture.workloads.push({...fixture.workloads[1],WorkloadId:'new-queued',WorkloadName:'New queued workload'});
        fixture.workloads[0].UserName='Updated owner';renderQueue(true);
      });
      assert(await queue.evaluate(n=>n.open));
      assert.equal(await queue.locator('.pai-queue-list').evaluate(n=>n.scrollTop),120);
      assert.equal(await queue.locator('.pai-queue-item').count(),28);
      assert.match(await summary.innerText(),locale==='zh'?/排队中的任务 28 个/:/28 queued workloads/);
      assert.match(await queue.locator('.pai-queue-item').first().textContent(),/Updated owner/);
      assert(await page.evaluate(()=>document.activeElement===document.querySelector('#paiQueue summary')));
      assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
      await capture(page, `queue-${locale}-${width}-open.png`, true);
      await page.keyboard.press('Space');
      assert.equal(await queue.evaluate(n=>n.open),false);
      await page.evaluate(()=>renderQueue(true));
      assert.equal(await queue.evaluate(n=>n.open),false);
      // A full render uses the state recorded by the native disclosure event.
      const toggle = () => summary.evaluate(n => new Promise(resolve => {
        n.parentElement.addEventListener('toggle', () => resolve(), { once: true });
        n.click();
      }));
      await toggle();
      await page.evaluate(()=>renderQueue(false));
      assert.equal(await queue.evaluate(n=>n.open),true);
      await toggle();
      await page.evaluate(()=>{fixture.workloads=[];renderQueue(true);});
      assert.equal(await queue.count(),0);
      await page.evaluate(()=>{
        fixture.workloads=[{WorkloadId:'only',WorkloadName:'Single queued workload',WorkloadType:'dlc',WorkloadStatus:'Pending',metrics:[],cards:[],job:{specs:[]}}];
        renderQueue(true);
      });
      assert.equal(await queue.evaluate(n=>n.open),false);
      assert.match(await summary.innerText(),locale==='zh'?/排队中的任务 1 个/:/1 queued workloads/);
      assert.deepEqual(errors,[]);
      console.log(`PASS ${locale} ${width}px: collapsed queue, counts, keyboard, scroll and focus retention, live update, route state and empty queue`);
      await page.close();
    }
  } finally {await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
