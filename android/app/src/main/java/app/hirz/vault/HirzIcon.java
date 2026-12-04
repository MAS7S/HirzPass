package app.hirz.vault;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Path;
import android.view.View;

final class HirzIcon extends View {
    private final String key;
    private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final int ink;
    private final int surface;

    HirzIcon(Context context, String key, boolean dark) {
        super(context);
        this.key = key;
        ink = Color.rgb(122, 93, 226);
        surface = dark ? Color.rgb(53, 44, 83) : Color.rgb(235, 227, 255);
        setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_NO);
    }

    @Override protected void onDraw(Canvas canvas) {
        super.onDraw(canvas);
        canvas.save();
        canvas.scale(getWidth() / 32f, getHeight() / 32f);
        paint.setColor(surface);
        paint.setStyle(Paint.Style.FILL);
        canvas.drawRoundRect(0, 0, 32, 32, 9, 9, paint);
        paint.setColor(ink);
        paint.setStrokeWidth(1.8f);
        paint.setStrokeCap(Paint.Cap.ROUND);
        paint.setStrokeJoin(Paint.Join.ROUND);
        paint.setStyle(Paint.Style.STROKE);
        switch (key) {
            case "home":
                shape(canvas, 7, 15, 16, 7, 25, 15);
                shape(canvas, 10, 14, 10, 24, 22, 24, 22, 14);
                break;
            case "browse":
                for (int x : new int[]{9, 18}) for (int y : new int[]{9, 18}) {
                    canvas.drawRoundRect(x, y, x + 5, y + 5, 1, 1, paint);
                }
                break;
            case "profile":
                canvas.drawCircle(16, 11, 4, paint);
                canvas.drawArc(8, 15, 24, 30, 195, 150, false, paint);
                break;
            case "settings":
                canvas.drawCircle(16, 16, 6, paint);
                for (int i = 0; i < 4; i++) {
                    canvas.drawLine(16, 7, 16, 10, paint);
                    canvas.rotate(90, 16, 16);
                }
                break;
            case "import":
                shape(canvas, 16, 7, 16, 20);
                shape(canvas, 11, 15, 16, 20, 21, 15);
                shape(canvas, 8, 23, 24, 23);
                break;
            case "security":
                shape(canvas, 16, 7, 23, 10, 22, 19, 16, 25, 10, 19, 9, 10, 16, 7);
                shape(canvas, 13, 15, 15, 18, 20, 13);
                break;
            default:
                canvas.drawCircle(12, 12, 4.5f, paint);
                shape(canvas, 15, 15, 23, 23, 25, 21);
                shape(canvas, 20, 20, 22, 18);
        }
        canvas.restore();
    }

    private void shape(Canvas canvas, float... points) {
        Path path = new Path();
        path.moveTo(points[0], points[1]);
        for (int i = 2; i < points.length; i += 2) path.lineTo(points[i], points[i + 1]);
        canvas.drawPath(path, paint);
    }
}
