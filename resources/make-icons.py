from PIL import Image, ImageDraw, ImageFont, ImageChops
import math, os
ORANGE=(217,72,15,255); WHITE=(255,255,255,255); DEEP=(168,52,8,255)
S=1024
def font(size):
    f=ImageFont.truetype('/tmp/brico.ttf',size); f.set_variation_by_name('ExtraBold'); return f

def pin_mask(S, cx, cy, R, tip):
    # A map pin whose point leans left like a chat bubble: "where are you?" as a message.
    m=Image.new('L',(S,S),0); d=ImageDraw.Draw(m)
    d.ellipse([cx-R,cy-R,cx+R,cy+R],fill=255)
    px,py=cx-R*0.42, tip
    dx,dy=px-cx,py-cy; dist=math.hypot(dx,dy); base=math.atan2(dy,dx); a=math.acos(R/dist)
    p1=(cx+R*math.cos(base+a), cy+R*math.sin(base+a)); p2=(cx+R*math.cos(base-a), cy+R*math.sin(base-a))
    d.polygon([p1,(px,py),p2],fill=255)
    return m

def text_mask(S, txt, cx, cy, size):
    m=Image.new('L',(S,S),0); d=ImageDraw.Draw(m); f=font(size)
    b=d.textbbox((0,0),txt,font=f); w=b[2]-b[0]; h=b[3]-b[1]
    d.text((cx-w/2-b[0], cy-h/2-b[1]), txt, font=f, fill=255)
    return m

def glyph(S, rings=True, scale=1.0):
    k=S/1024
    cx=548*k; cy=410*k; R=185*k*scale; tip=cy+(330*k*scale)
    layer=Image.new('RGBA',(S,S),(0,0,0,0))
    if rings:
        rl=Image.new('RGBA',(S,S),(0,0,0,0)); d=ImageDraw.Draw(rl)
        for (w,h,a,wd) in [(200,44,235,16),(340,78,150,14)]:
            w*=k*scale; h*=k*scale; y=tip+6*k; rx=cx-R*0.42
            d.ellipse([rx-w/2,y-h/2,rx+w/2,y+h/2],outline=(255,255,255,a),width=max(1,int(wd*k)))
        layer=Image.alpha_composite(layer,rl)
    pm=pin_mask(S,cx,cy,R,tip)
    tm=text_mask(S,'U?',cx+4*k,cy+2*k,int(215*k*scale))
    pin=Image.new('RGBA',(S,S),WHITE); pin.putalpha(pm)
    layer=Image.alpha_composite(layer,pin)
    txt=Image.new('RGBA',(S,S),ORANGE); txt.putalpha(ImageChops.multiply(tm,pm))
    layer=Image.alpha_composite(layer,txt)
    return layer, pm, tm

def bg(S, shape):
    im=Image.new('RGBA',(S,S),(0,0,0,0)); d=ImageDraw.Draw(im)
    # subtle diagonal gradient
    g=Image.new('RGBA',(S,S)); gd=ImageDraw.Draw(g)
    for y in range(S):
        t=y/S; c=tuple(int(ORANGE[i]*(1-t*0.25)+DEEP[i]*(t*0.25)) for i in range(3))+(255,)
        gd.line([(0,y),(S,y)],fill=c)
    m=Image.new('L',(S,S),0); md=ImageDraw.Draw(m)
    if shape=='square': md.rounded_rectangle([0,0,S-1,S-1],radius=int(S*0.22),fill=255)
    elif shape=='circle': md.ellipse([0,0,S-1,S-1],fill=255)
    else: md.rectangle([0,0,S,S],fill=255)
    g.putalpha(m); return g

out='/tmp/icon/res'
dens={'mdpi':1,'hdpi':1.5,'xhdpi':2,'xxhdpi':3,'xxxhdpi':4}
fg,_,_=glyph(S)
# adaptive foreground (108dp)
for n,f in dens.items():
    d=f'{out}/mipmap-{n}'; os.makedirs(d,exist_ok=True)
    fg.resize((int(108*f),)*2,Image.LANCZOS).save(f'{d}/ic_launcher_foreground.png')
    # legacy icons: glyph scaled up a bit (legacy has no 66/108 crop)
    for shape,name in [('square','ic_launcher'),('circle','ic_launcher_round')]:
        b=bg(S,shape); g2,_,_=glyph(S)
        zoom=g2.resize((int(S*1.32),)*2,Image.LANCZOS); off=(S-zoom.size[0])//2
        canvas=Image.new('RGBA',(S,S),(0,0,0,0)); canvas.paste(zoom,(off,off),zoom)
        b2=b.copy(); b2.alpha_composite(canvas); b2.putalpha(ImageChops.multiply(b2.getchannel('A'),b.getchannel('A')))
        b2.resize((int(48*f),)*2,Image.LANCZOS).save(f'{d}/{name}.png')
    # monochrome (themed icons): silhouette with the U? cut out
    _,pm,tm=glyph(S,rings=False)
    mono=Image.new('RGBA',(S,S),WHITE); mono.putalpha(ImageChops.subtract(pm,tm))
    mono.resize((int(108*f),)*2,Image.LANCZOS).save(f'{d}/ic_launcher_monochrome.png')
    # notification icon (24dp, white silhouette)
    dd=f'{out}/drawable-{n}'; os.makedirs(dd,exist_ok=True)
    big=mono.resize((int(S*1.45),)*2,Image.LANCZOS); off=(S-big.size[0])//2
    c=Image.new('RGBA',(S,S),(0,0,0,0)); c.paste(big,(off,off+int(S*0.05)),big)
    c.resize((int(24*f),)*2,Image.LANCZOS).save(f'{dd}/ic_stat_notify.png')

# splash screens (legacy Android < 12)
import glob
sizes={'drawable':(480,320),'drawable-land-mdpi':(480,320),'drawable-land-hdpi':(800,480),'drawable-land-xhdpi':(1280,720),'drawable-land-xxhdpi':(1600,960),'drawable-land-xxxhdpi':(1920,1280),
 'drawable-port-mdpi':(320,480),'drawable-port-hdpi':(480,800),'drawable-port-xhdpi':(720,1280),'drawable-port-xxhdpi':(960,1600),'drawable-port-xxxhdpi':(1280,1920)}
for folder,(w,h) in sizes.items():
    im=Image.new('RGBA',(w,h),ORANGE)
    s=int(min(w,h)*0.62); g,_,_=glyph(1024); g=g.resize((s,s),Image.LANCZOS)
    im.alpha_composite(g,((w-s)//2,(h-s)//2 - int(min(w,h)*0.04)))
    d=ImageDraw.Draw(im); f=font(max(14,int(min(w,h)*0.085)))
    t='Wer na U?'; b=d.textbbox((0,0),t,font=f)
    d.text(((w-(b[2]-b[0]))/2-b[0], (h+s)//2 - int(min(w,h)*0.06)), t, font=f, fill=WHITE)
    os.makedirs(f'{out}/{folder}',exist_ok=True); im.convert('RGB').save(f'{out}/{folder}/splash.png')

# previews
prev=Image.new('RGBA',(1200,420),(242,239,232,255))
for i,(shape) in enumerate(['square','circle']):
    b=bg(512,shape); g2,_,_=glyph(512); zoom=g2.resize((int(512*1.32),)*2,Image.LANCZOS); off=(512-zoom.size[0])//2
    c=Image.new('RGBA',(512,512),(0,0,0,0)); c.paste(zoom,(off,off),zoom); b.alpha_composite(c); b.putalpha(ImageChops.multiply(b.getchannel('A'),bg(512,shape).getchannel('A')))
    b=b.resize((300,300),Image.LANCZOS); prev.alpha_composite(b,(60+i*360,60))
mono=Image.open(f'{out}/mipmap-xxxhdpi/ic_launcher_monochrome.png').resize((300,300))
dark=Image.new('RGBA',(300,300),(40,44,52,255)); m2=Image.new('L',(300,300),0); ImageDraw.Draw(m2).ellipse([0,0,299,299],fill=255)
tint=Image.new('RGBA',(300,300),(200,220,255,255)); tint.putalpha(mono.getchannel('A')); dark.alpha_composite(tint); dark.putalpha(m2)
prev.alpha_composite(dark,(780,60))
prev.save('/tmp/icon/preview.png')
# play store 512
b=bg(512,'full'); g2,_,_=glyph(512); b.alpha_composite(g2); b.convert('RGB').save('/tmp/icon/playstore-512.png')
print('done')
