package app.hirz.vault;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

/** Reads only the application data needed to fill a card draft. */
final class ContactlessCardReader {
    interface Channel { byte[] exchange(byte[] command) throws IOException; }
    record Card(String number, String expiry) {}
    private record Tlv(int tag, byte[] value) {}
    private record Tag(int value, int end) {}

    private static final List<String> PAYMENT_RIDS = Arrays.asList(
        "a000000003", "a000000004", "a000000025", "a000000065", "a000000152",
        "a000000333", "a000000324", "a000000277", "a000000228", "a000000524");
    private static final SecureRandom RANDOM = new SecureRandom();

    static Card read(Channel channel) throws IOException {
        var directory = select(channel, "2PAY.SYS.DDF01".getBytes(StandardCharsets.US_ASCII));
        for (Tlv entry : directory) {
            if (entry.tag() != 0x4f || entry.value().length < 5 || entry.value().length > 16) continue;
            String rid = hex(Arrays.copyOf(entry.value(), 5));
            if (!PAYMENT_RIDS.contains(rid)) continue;
            var application = select(channel, entry.value());
            if (application.isEmpty()) continue;
            byte[] dol = value(application, 0x9f38);
            byte[] data = processingOptions(dol);
            if (data == null) continue;
            var records = new ArrayList<>(application);
            var options = parse(exchange(channel, 0x80, 0xa8, 0, 0, data));
            records.addAll(options);
            Card found = cardFrom(records);
            if (found != null) return found;
            byte[] afl = value(options, 0x94);
            byte[] formatOne = value(options, 0x80);
            if (afl.length == 0 && formatOne.length > 2) afl = Arrays.copyOfRange(formatOne, 2, formatOne.length);
            int reads = 0;
            for (int i = 0; i + 3 < afl.length && reads < 24; i += 4) {
                int sfi = unsigned(afl[i]) >>> 3;
                int first = unsigned(afl[i + 1]);
                int last = unsigned(afl[i + 2]);
                if (sfi < 1 || sfi > 30 || first < 1 || last < first || last > 16) continue;
                for (int record = first; record <= last && reads++ < 24; record++) {
                    records.addAll(parse(exchange(channel, 0, 0xb2, record, (sfi << 3) | 4, new byte[0])));
                    found = cardFrom(records);
                    if (found != null) return found;
                }
            }
        }
        return null;
    }

    private static List<Tlv> select(Channel channel, byte[] name) throws IOException {
        return parse(exchange(channel, 0, 0xa4, 4, 0, name));
    }

    private static byte[] exchange(Channel channel, int cla, int ins, int p1, int p2, byte[] data) throws IOException {
        byte[] command = new byte[data.length == 0 ? 5 : data.length + 6];
        command[0] = (byte) cla;
        command[1] = (byte) ins;
        command[2] = (byte) p1;
        command[3] = (byte) p2;
        if (data.length != 0) {
            command[4] = (byte) data.length;
            System.arraycopy(data, 0, command, 5, data.length);
        }
        byte[] reply = channel.exchange(command);
        if (reply.length < 2 || reply.length > 4096) return new byte[0];
        int size = reply.length - 2;
        if (unsigned(reply[size]) == 0x6c && size == 0) {
            command[command.length - 1] = reply[1];
            reply = channel.exchange(command);
            if (reply.length < 2 || reply.length > 4096) return new byte[0];
            size = reply.length - 2;
        }
        return unsigned(reply[size]) == 0x90 && reply[size + 1] == 0 ? Arrays.copyOf(reply, size) : new byte[0];
    }

    private static byte[] processingOptions(byte[] dol) {
        var data = new ByteArrayOutputStream();
        for (int offset = 0; offset < dol.length; ) {
            Tag tag = tag(dol, offset, dol.length);
            if (tag == null || tag.end() >= dol.length) return null;
            int length = unsigned(dol[tag.end()]);
            offset = tag.end() + 1;
            if (data.size() + length > 127) return null;
            byte[] field = new byte[length];
            if (tag.value() == 0x9f37) RANDOM.nextBytes(field);
            if (tag.value() == 0x9f66 && length == 4) field[0] = 0x20;
            data.write(field, 0, field.length);
        }
        byte[] value = data.toByteArray();
        byte[] wrapped = new byte[value.length + 2];
        wrapped[0] = (byte) 0x83;
        wrapped[1] = (byte) value.length;
        System.arraycopy(value, 0, wrapped, 2, value.length);
        return wrapped;
    }

    private static Card cardFrom(List<Tlv> fields) {
        String track = hex(fields, 0x57);
        if (track.isEmpty()) track = hex(fields, 0x9f6b);
        int separator = track.indexOf('d');
        if (separator >= 12 && separator + 5 <= track.length()) {
            Card card = card(track.substring(0, separator), track.substring(separator + 1, separator + 5));
            if (card != null) return card;
        }
        String expiry = hex(fields, 0x5f24);
        if (expiry.length() != 6) return null;
        return card(hex(fields, 0x5a).replaceFirst("f$", ""), expiry.substring(0, 4));
    }

    private static Card card(String number, String yymm) {
        if (!number.matches("[0-9]{12,19}") || !yymm.matches("[0-9]{2}(0[1-9]|1[0-2])")) return null;
        int total = 0;
        for (int i = 0; i < number.length(); i++) {
            int digit = number.charAt(i) - '0';
            if ((number.length() - i) % 2 == 0) digit = digit * 2 > 9 ? digit * 2 - 9 : digit * 2;
            total += digit;
        }
        return total % 10 == 0 ? new Card(number, yymm.substring(2) + "/" + yymm.substring(0, 2)) : null;
    }

    private static byte[] value(List<Tlv> fields, int tag) {
        for (Tlv field : fields) if (field.tag() == tag) return field.value();
        return new byte[0];
    }

    private static String hex(List<Tlv> fields, int tag) { return hex(value(fields, tag)); }

    private static String hex(byte[] bytes) {
        StringBuilder result = new StringBuilder(bytes.length * 2);
        for (byte item : bytes) {
            result.append(Character.forDigit(unsigned(item) >>> 4, 16));
            result.append(Character.forDigit(unsigned(item) & 15, 16));
        }
        return result.toString();
    }

    private static List<Tlv> parse(byte[] bytes) {
        var fields = new ArrayList<Tlv>();
        parse(bytes, 0, bytes.length, 0, fields);
        return fields;
    }

    private static void parse(byte[] bytes, int offset, int end, int depth, List<Tlv> out) {
        if (depth > 8) return;
        while (offset < end && out.size() < 128) {
            int first = unsigned(bytes[offset]);
            if (first == 0 || first == 0xff) { offset++; continue; }
            Tag tag = tag(bytes, offset, end);
            if (tag == null || tag.end() >= end) return;
            offset = tag.end();
            int length = unsigned(bytes[offset++]);
            if (length >= 128) {
                int count = length & 127;
                if (count == 0 || count > 2 || offset + count > end) return;
                length = 0;
                while (count-- > 0) length = (length << 8) | unsigned(bytes[offset++]);
            }
            if (length > end - offset) return;
            if ((first & 0x20) != 0) parse(bytes, offset, offset + length, depth + 1, out);
            else out.add(new Tlv(tag.value(), Arrays.copyOfRange(bytes, offset, offset + length)));
            offset += length;
        }
    }

    private static Tag tag(byte[] bytes, int offset, int end) {
        int first = unsigned(bytes[offset++]);
        if ((first & 31) != 31) return new Tag(first, offset);
        int value = first;
        for (int i = 0; i < 2 && offset < end; i++) {
            int part = unsigned(bytes[offset++]);
            value = (value << 8) | part;
            if (part < 128) return new Tag(value, offset);
        }
        return null;
    }

    private static int unsigned(byte value) { return value & 255; }
}
