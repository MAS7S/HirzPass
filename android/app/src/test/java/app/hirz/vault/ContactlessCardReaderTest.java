package app.hirz.vault;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import java.util.ArrayDeque;
import java.util.HexFormat;
import java.util.List;
import org.junit.Test;

public class ContactlessCardReaderTest {
    private static final HexFormat HEX = HexFormat.of();
    private static byte[] bytes(String value) { return HEX.parseHex(value); }

    @Test public void readsDraftFieldsThroughAflWithoutSendingPaymentCommands() throws Exception {
        var replies = new ArrayDeque<>(List.of(
            "6f0961074f05a0000000039000",
            "6f069f38039f66049000",
            "80060000100101009000",
            "70105a0841111111111111115f24032911309000"));
        var commands = new ArrayDeque<>(List.of(
            "00a404000e325041592e5359532e444446303100",
            "00a4040005a00000000300",
            "80a800000683042000000000",
            "00b2011400"));
        var card = ContactlessCardReader.read(command -> {
            assertArrayEquals(bytes(commands.remove()), command);
            return bytes(replies.remove());
        });
        assertEquals(new ContactlessCardReader.Card("4111111111111111", "11/29"), card);
        assertEquals(0, commands.size());
    }

    @Test public void readsTrackWithNoAdditionalRecordWhenAlreadyPresent() throws Exception {
        var replies = new ArrayDeque<>(List.of("6f0961074f05a0000000039000", "6f0080009000",
            "7710570e4111111111111111d2911201000f9000"));
        var card = ContactlessCardReader.read(command -> bytes(replies.remove()));
        assertEquals(new ContactlessCardReader.Card("4111111111111111", "11/29"), card);
        assertEquals(0, replies.size());
    }

    @Test public void ignoresUnknownApplicationsAndMalformedDirectory() throws Exception {
        for (String directory : List.of("6f0961074f0501020304059000", "6f8201ff4f059000")) {
            var replies = new ArrayDeque<>(List.of(directory));
            assertNull(ContactlessCardReader.read(command -> bytes(replies.remove())));
            assertEquals(0, replies.size());
        }
    }
}
