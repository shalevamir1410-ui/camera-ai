# CameraAI 📷

## מה זה?
אפליקציית PWA לנהגים ישראלים — התראות קוליות על מצלמות מהירות בזמן אמת.
פועלת ישירות בדפדפן הנייד, ללא הורדה מחנות.

## תכונות
- מפה עם מצלמות ידועות (Leaflet + OpenStreetMap)
- GPS בזמן אמת + חישוב מרחק (Haversine)
- התראות קוליות בעברית — 3 מצבי קול: רגוע / שוטר / היפ
- מרחק התראה דינמי לפי מהירות
- דיווח מצלמות חדשות מהמיקום הנוכחי
- מצלמות בדיקה להדגמה
- ייצוא / ייבוא JSON
- נעילת מסך (Wake Lock)
- עבודה אופליין (Service Worker)
- ללא עלות — ממשקי API חינמיים בלבד

---

## הרצה מקומית

> **חובה**: הרץ דרך שרת HTTP (לא `file://`) כדי שה-Service Worker וה-GPS יעבדו.

```bash
# Option 1: Python
python -m http.server 8080

# Option 2: Node.js
npx serve .

# Option 3: VS Code
# התקן את "Live Server", לחץ ימני על index.html → Open with Live Server
```

פתח: `http://localhost:8080`

---

## פריסה חינמית על GitHub Pages

1. צור repository ב-GitHub (ציבורי)
2. דחוף את הקבצים:

```bash
git init
git add .
git commit -m "Initial CameraAI PWA"
git remote add origin https://github.com/YOUR_USERNAME/camera-ai.git
git push -u origin main
```

3. ב-Settings → Pages → Source: "Deploy from branch" → main → / (root)
4. האפליקציה תהיה זמינה בכתובת: `https://YOUR_USERNAME.github.io/camera-ai`

---

## יצירת אייקונים PNG

פתח את `icons/generate_icons.html` בדפדפן והורד את שני הקבצים.
שמור כ-`icons/icon-192.png` ו-`icons/icon-512.png`.

> ללא קבצי ה-PNG, ה-PWA יעבוד אך לא יציג אייקון בהתקנה.

---

## הוספת מצלמות אמיתיות

ערוך את `cameras.json` והוסף מצלמות בפורמט:

```json
{
  "id": 100,
  "lat": 32.0853,
  "lng": 34.7818,
  "type": "מצלמת מהירות",
  "description": "תיאור המיקום",
  "placeholder": false
}
```

שדות `type` מקובלים:
- `"מצלמת מהירות"` — מצלמת מהירות רגילה
- `"מצלמת רמזור"` — מצלמת רמזור
- `"מצלמת ממוצעת"` — מצלמת ממוצע מהירות
- `"מצלמת בדיקה"` — לצורכי פיתוח

---

## מבנה הפרויקט

```
camera-ai/
├── index.html          # מבנה האפליקציה (HTML)
├── app.js              # כל הלוגיקה (GPS, התראות, קול, מפה)
├── style.css           # עיצוב כהה, RTL, mobile-first
├── cameras.json        # מצלמות seed (ניתן לעריכה)
├── manifest.json       # הגדרות PWA
├── sw.js               # Service Worker (אופליין)
└── icons/
    ├── icon.svg              # אייקון SVG (ניתן להצגה ישירה)
    └── generate_icons.html   # כלי ליצירת PNG 192/512
```

---

## טכנולוגיות

| טכנולוגיה | שימוש |
|---|---|
| [Leaflet.js](https://leafletjs.com/) | מפה אינטראקטיבית |
| [OpenStreetMap](https://www.openstreetmap.org/) | נתוני מפה חינמיים |
| Geolocation API | GPS בזמן אמת |
| Web Speech API | התראות קוליות בעברית |
| Web Audio API | ביפ fallback |
| Screen Wake Lock API | מניעת כיבוי מסך |
| Service Worker | עבודה אופליין |
| localStorage | שמירת מצלמות מדווחות |

---

## אבטחה והגנה על פרטיות

- כל הנתונים נשמרים **מקומית בלבד** (`localStorage`)
- לא נשלחים נתוני מיקום לשרת חיצוני
- אין צורך בחשבון או הרשמה
- קוד פתוח לחלוטין

---

## רישיון

MIT — חינמי לשימוש אישי ומסחרי.
