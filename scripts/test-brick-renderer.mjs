import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const service = await createServer({server:{host:'127.0.0.1',port:0,hmr:false}});
let browser;
try {
  await service.listen();
  browser = await chromium.launch({args:['--disable-gpu','--use-angle=swiftshader','--enable-unsafe-swiftshader']});
  const page = await browser.newPage();
  page.on('console', m => { if (m.type()==='error') console.error(m.text()); });
  await page.route('**/check',r=>r.fulfill({contentType:'text/html',body:'<html></html>'}));
  await page.goto(service.resolvedUrls.local[0]+'check');
  const results = await page.evaluate(async () => {
    const T = await import('/node_modules/.vite/deps/three.js');
    const {createBrickMesh} = await import('/src/brick-renderer.js');
    const {buildVoxelBricks} = await import('/src/voxel-bricks.js');
    const renderer = new T.WebGLRenderer({antialias:false});
    const width = 300, height = 212;
    renderer.setSize(width,height);
    const cam = new T.PerspectiveCamera(61,width/height,.01,2000);
    const original = new T.Scene(), traced = new T.Scene();
    const grid = {bbox:{min:[0,0,0]},unit:{x:1}};
    const indices = [], colors = [], samples = [];
    // Straddle mask words, bricks, 64³ boxes and 256³ groups at >32-bit indices.
    const nx=50000, ny=4096;
    for (let x=231;x<280;x++) for(let z=242;z<269;z++) {
      for(let y=61;y<64+((x*7+z*3)%5);y++) {
        if ((x+z)%13===0) continue;
        samples.push([x,y,z]);
        indices.push(x+nx*(y+ny*z));
        colors.push((x & 1 ? 255 : 0) | ((y & 1 ? 255 : 0)<<8) | ((z & 1 ? 255 : 100)<<16));
      }
    }
    const boxes = new T.InstancedMesh(new T.BoxGeometry(),new T.MeshBasicMaterial(),indices.length);
    samples.forEach(([x,y,z],i)=>{
      boxes.setMatrixAt(i,new T.Matrix4().makeTranslation(x+.5,y+.5,z+.5));
      const c = colors[i];
      boxes.setColorAt(i,new T.Color((c&255)/255,((c>>8)&255)/255,(c>>16)/255));
    });
    original.add(boxes);
    for(const data of buildVoxelBricks({indices,colors},nx,ny)) traced.add(createBrickMesh(data,grid));
    const read = scene => {
      renderer.render(scene,cam);
      const gl=renderer.getContext(), pixels=new Uint8Array(width*height*4);
      gl.readPixels(0,0,width,height,gl.RGBA,gl.UNSIGNED_BYTE,pixels);
      return pixels;
    };
    const checks=[];
    for(const p of [[270,111,270],[225,52,230],[302,73,255],[240,83,243],[255,100,255]]) {
      cam.position.fromArray(p);
      cam.lookAt(255.17,64.33,255.8);
      const ref=read(original), actual=read(traced);
      let diff=0,lit=0,wrong=0,missing=0,extra=0;
      const set = new Map(indices.map((index,i)=>[index,colors[i]]));
      const dir = new T.Vector3();
      for(let i=0;i<ref.length;i+=4) {
        if (ref[i+2]) lit++;
        if ([0,1,2].some(c=>Math.abs(ref[i+c]-actual[i+c])>2)) {
          diff++;
          if(!actual[i+2]) missing++;
          if(!ref[i+2]) extra++;
        }
        {
          // Triangle edge coverage depends on the rasterizer's subpixel
          // precision. Check every pixel with a double precision ray.
          dir.set(((i/4)%width+.5)*2/width-1,(Math.floor(i/4/width)+.5)*2/height-1,0).unproject(cam).sub(cam.position).normalize();
          let expected=0;
          const cell=p.map(Math.floor), d=dir.toArray();
          for(let step=0;step<250;step++) {
            const hit=set.get(cell[0]+nx*(cell[1]+ny*cell[2]));
            if(hit!==undefined){expected=hit;break;}
            const a=(cell[0]+(d[0]>0?1:0)-p[0])/d[0];
            const b=(cell[1]+(d[1]>0?1:0)-p[1])/d[1];
            const c=(cell[2]+(d[2]>0?1:0)-p[2])/d[2];
            const axis=a<=b && a<=c ? 0 : b<=c ? 1 : 2;
            cell[axis]+=Math.sign(d[axis]);
          }
          const rgb=new T.Color((expected&255)/255,((expected>>8)&255)/255,(expected>>16)/255).convertLinearToSRGB();
          if (rgb.toArray().some((v,j)=>Math.abs(actual[i+j]-255*v)>2)) wrong++;
        }
      }
      checks.push({lit,diff,missing,extra,wrong});
    }
    renderer.dispose();
    return checks;
  });
  console.log(results);
  for(const {lit,diff,wrong} of results) assert.ok(lit>1000 && diff<lit*.02 && wrong<lit*.001);
} finally {
  await browser?.close();
  await service.close();
}
