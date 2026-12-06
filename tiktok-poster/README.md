# TikTok Poster

ส่งคลิปเข้ากล่องจดหมาย (inbox) ของบัญชี TikTok ผ่าน Content Posting API ทางการ แล้วไปปักตะกร้าและโพสต์ในแอป

## ตั้งค่าครั้งแรก

1. สร้างแอปที่ developers.tiktok.com → เพิ่ม product **Login Kit** และ **Content Posting API** → ขอ scope `user.info.basic`, `video.upload`
   - ระหว่างทดสอบใช้ Sandbox แล้วเพิ่มบัญชี TikTok ของตัวเองเป็น target user ได้ ไม่ต้องรอ audit
2. เปิด tunnel HTTPS ไปที่เครื่องนี้ เช่น `cloudflared tunnel --url http://localhost:3000`
3. เอา `https://<tunnel>/callback` ไปลงทะเบียนเป็น Redirect URI ในแอป TikTok
4. `cp .env.example .env` แล้วกรอกค่า
5. `npm start` → เปิด http://localhost:3000 → กด "ล็อกอิน TikTok"
6. ล็อกอินเสร็จแล้วปิด tunnel ได้ token จะต่ออายุเองประมาณ 1 ปี

ต้องใช้ Node 20.6 ขึ้นไป และไม่มี dependency เพิ่ม

## ใช้งาน

วางไฟล์ในโฟลเดอร์ `clips/`

```
clips/
  shirt-01.mp4              คลิป (.mp4 / .mov / .webm)
  shirt-01.txt              แคปชัน (ถ้ามี)
  shirt-01.product.txt      ชื่อสินค้าที่ต้องปัก (ถ้ามี) ไว้เป็นโน้ตเตือน
```

กด "ส่งเข้า TikTok" → รอสถานะ "เข้า inbox แล้ว" → ในแอป TikTok แตะแจ้งเตือน → วางแคปชัน → เพิ่มลิงก์ → สินค้า → โพสต์

ถ้าจะเปิดหน้านี้จากมือถือเพื่อกดคัดลอกแคปชัน ให้ตั้ง `HOST=0.0.0.0` แล้วเข้า `http://<IP เครื่อง>:3000` จาก Wi-Fi เดียวกัน หน้านี้ไม่มีรหัสผ่าน จึงไม่ควรเปิดในเครือข่ายสาธารณะ

## ข้อจำกัดของ TikTok

- API ใส่แคปชันหรือแนบสินค้าให้คลิปใน inbox ไม่ได้ ต้องทำในแอป
- จำนวนคลิปที่ค้างใน inbox ต่อวันมีจำกัด ถ้าเจอ error `spam_risk_too_many_pending_share` ให้โพสต์หรือลบคลิปที่ค้างก่อน
- init upload จำกัดประมาณ 6 ครั้งต่อนาทีต่อบัญชี

## ไฟล์ที่เก็บในเครื่อง

`data/tokens.json` (access/refresh token) และ `data/state.json` (สถานะการส่ง) ถูกใส่ใน `.gitignore` แล้ว ห้าม commit
