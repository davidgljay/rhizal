const { graphql } = require('../apis/graphql');
const Message = require('../models/message');
const Signal = require('../apis/signal');

jest.mock('../apis/signal');
jest.mock('../apis/graphql');

describe('Message', () => {
    let message;

    afterEach(() => {
        jest.clearAllMocks();
    });

    describe('get', () => {
        it('should fetch a message by id', async () => {
            const mockMessage = {
                id: '1',
                text: 'Hello, world!',
                from_user: true,
                membership: {
                    id: '2',
                    user: {
                        phone: 'user1'
                    }
                },
                community: {
                    id: '3',
                    bot_phone: 'bot_phone'
                },
                sent_time: '2023-10-01T00:00:00Z'
            };
            graphql.mockResolvedValue({ data: { message: mockMessage } });

            const result = await Message.get('1');

            expect(graphql).toHaveBeenCalledWith(expect.any(String), { id: '1' });
            expect(result).toEqual(mockMessage);
        });

        it('should throw an error if fetching the message fails', async () => {
            const errorMessage = 'Error fetching message';
            graphql.mockRejectedValue(new Error(errorMessage));

            await expect(Message.get('1')).rejects.toThrow(errorMessage);
        });
    });

    describe('create', () => {
        it('should create a new message', async () => {
            const mockMessage = {
                id: '1',
                text: 'Hello, world!',
                signal_timestamp: 1234567890,
                from_user: true,
                membership: {
                    id: '2',
                    user: {
                        phone: 'user1'
                    }
                },
                community: {
                    id: '3',
                    bot_phone: 'bot_phone'
                }
            };
            const messageVars = {
                community_id: 'community_1',
                from_user: true,
                membership_id: 'membership_1',
                text: 'Hello, world!',
                signal_timestamp: 1696118400000,
                about_membership_id: null,
                message_type: 'message'
            }
            graphql.mockResolvedValue({ data: { insert_messages_one: mockMessage } });
            const ms_time = new Date('2023-10-01T00:00:00Z').getTime();
            const result = await Message.create('community_1', 'membership_1', 'Hello, world!', ms_time, true);

            expect(graphql).toHaveBeenCalledWith( expect.stringContaining('mutation CreateMessage($community_id: uuid!, $from_user: Boolean!, $membership_id: uuid!, $text: String!, $signal_timestamp: bigint!, $about_membership_id: uuid = null, $message_type: String = "message")'), messageVars );
            expect(result).toEqual(mockMessage);
        });

        it('should throw an error if creating the message fails', async () => {
            const errorMessage = 'Error creating message';
            graphql.mockRejectedValue(new Error(errorMessage));
            const ms_time = new Date('2023-10-01T00:00:00Z').getTime();
            await expect(Message.create('community_1', 'membership_1', 'Hello, world!', ms_time, ['user2', 'user3'])).rejects.toThrow(errorMessage);
        });
    });

    describe('send', () => {
        it('should send a message via WebSocket and log it', async () => {
            const mockCreate = jest.spyOn(Message, 'create').mockResolvedValue({});
            const mockSend = jest.spyOn(Signal, 'send').mockImplementation(() => ({timestamp: 1234567890}));

            await Message.send('community_1', 'membership_1', 'to_phone', 'from_phone', 'Hello, world!', true);

            expect(mockCreate).toHaveBeenCalledWith('community_1', 'membership_1', '', 1234567890, false, null, 'message');
            expect(mockSend).toHaveBeenCalledWith(['to_phone'], 'from_phone', 'Hello, world!');

            mockCreate.mockRestore();
            mockSend.mockRestore();
        });

        it('should send a message via WebSocket without logging it', async () => {
            const mockCreate = jest.spyOn(Message, 'create');
            const mockSend = jest.spyOn(Signal, 'send').mockImplementation(() => ({timestamp: 1234567890}));

            await Message.send('community_1', 'membership_1', 'to_phone', 'from_phone', 'Hello, world!', false);

            expect(mockCreate).not.toHaveBeenCalled();
            expect(mockSend).toHaveBeenCalledWith(['to_phone'], 'from_phone', 'Hello, world!');

            mockCreate.mockRestore();
            mockSend.mockRestore();
        });

        it('should delay sending the message in non-test environments', async () => {
            const originalEnv = process.env.NODE_ENV;
            process.env.NODE_ENV = 'production';

            const mockSend = jest.spyOn(Signal, 'send').mockImplementation(() => ({timestamp: 1234567890}));
            const mockDelay = jest.spyOn(global, 'setTimeout');

            await Message.send('community_1', 'membership_1', 'to_phone', 'from_phone', 'Hello, world!', false);

            expect(mockDelay).toHaveBeenCalledWith(expect.any(Function), 1000);
            expect(mockSend).toHaveBeenCalledWith(['to_phone'], 'from_phone', 'Hello, world!');

            process.env.NODE_ENV = originalEnv;
            mockSend.mockRestore();
            mockDelay.mockRestore();
        });

        it('should not delay sending the message in test environments', async () => {
            const mockSend = jest.spyOn(Signal, 'send').mockImplementation(() => ({timestamp: 1234567890}));
            const mockDelay = jest.spyOn(global, 'setTimeout');

            await Message.send('community_1', 'membership_1', 'to_phone', 'from_phone', 'Hello, world!', false);

            expect(mockDelay).not.toHaveBeenCalled();
            expect(mockSend).toHaveBeenCalledWith(['to_phone'], 'from_phone', 'Hello, world!');

            mockSend.mockRestore();
            mockDelay.mockRestore();
        });
    });

    describe('send_announcement', () => {
        const Announcement = require('../models/announcement');

        it('records the latest draft as an announcement and sends it', async () => {
            graphql.mockResolvedValueOnce({ data: { messages: [{ id: 'message_1', text: 'draft announcement' }] } });
            const create = jest.spyOn(Announcement, 'create').mockResolvedValue('announcement_1');
            const run = jest.spyOn(Announcement, 'run').mockResolvedValue({ sent: 2 });

            const result = await Message.send_announcement('community_1', 'membership_1');

            expect(graphql).toHaveBeenCalledWith(expect.stringContaining('draft_announcement'), { community_id: 'community_1', membership_id: 'membership_1' });
            expect(create).toHaveBeenCalledWith({ community_id: 'community_1', author_id: 'membership_1', text: 'draft announcement', source: 'signal' });
            expect(run).toHaveBeenCalledWith('announcement_1');
            expect(result).toEqual({ sent: 2 });
            create.mockRestore();
            run.mockRestore();
        });

        it('does nothing when there is no draft', async () => {
            graphql.mockResolvedValueOnce({ data: { messages: [] } });
            const create = jest.spyOn(Announcement, 'create');

            await Message.send_announcement('community_1', 'membership_1');

            expect(create).not.toHaveBeenCalled();
            expect(Signal.send).not.toHaveBeenCalled();
            create.mockRestore();
        });

        it('should handle errors when sending an announcement', async () => {
            const errorMessage = 'Error sending announcement';
            graphql.mockRejectedValue(new Error(errorMessage));

            await expect(Message.send_announcement('community_1', 'membership_1')).rejects.toThrow(errorMessage);
        });
    });

    describe('send_tracked', () => {
        it('reports success and logs metadata only', async () => {
            Signal.send.mockResolvedValueOnce({ timestamp: 123 });
            graphql.mockResolvedValueOnce({ data: { insert_messages_one: { id: 'm', membership: { id: 'x', user: { phone: 'p' } }, community: { id: 'c', bot_phone: 'b' }, type: 'announcement' } } });

            const ok = await Message.send_tracked('c', 'x', 'p', 'b', 'Hello', 'announcement', 0);

            expect(ok).toBe(true);
            expect(Signal.send).toHaveBeenCalledWith(['p'], 'b', 'Hello');
            expect(graphql.mock.calls[0][1]).toEqual(expect.objectContaining({ text: '', message_type: 'announcement' }));
        });

        it('reports failure when Signal returns no timestamp', async () => {
            Signal.send.mockResolvedValueOnce({});
            expect(await Message.send_tracked('c', 'x', 'p', 'b', 'Hello', 'announcement', 0)).toBe(false);
        });
    });

    describe('send_to_permission', () => {

        afterEach(() => {
            jest.clearAllMocks();
        });

        it('should send a message to onboarding groups if they exist', async () => {
            const mockSend = jest.spyOn(Message, 'send').mockResolvedValue({});
            const mockCommunity = {
                id: 'community_1',
                bot_phone: 'bot_phone',
                groups: [
                    { id: 'onboarding_group_1', group_id: 'onboarding_group_id_1' },
                    { id: 'onboarding_group_2', group_id: 'onboarding_group_id_2' }
                ]
            };
            graphql.mockResolvedValue({ data: { communities: [mockCommunity] } });

            await Message.send_to_permission('community_1', 'sender_id', 'Hello, onboarding!', 'onboarding');

            expect(graphql).toHaveBeenCalledWith(expect.stringContaining('query SendToPermission'), { community_id: 'community_1', permission: ['onboarding'] });
            expect(mockSend).toHaveBeenCalledTimes(2);
            expect(mockSend).toHaveBeenNthCalledWith(1,
                'community_1',
                'sender_id', // No specific membership_id for group messages
                'group.onboarding_group_id_1',
                'bot_phone',
                'Hello, onboarding!',
                true, 
                'sender_id',
                `relay_to_onboarding_group`,
                0
            );
            expect(mockSend).toHaveBeenNthCalledWith(2,
                'community_1',
                'sender_id', // No specific membership_id for group messages
                'group.onboarding_group_id_2',
                'bot_phone',
                'Hello, onboarding!',
                true, 
                'sender_id',
                `relay_to_onboarding_group`,
                0
            );

            mockSend.mockRestore();
        });


        it('should handle errors when fetching community data', async () => {
            graphql.mockResolvedValue({ data: { communities: [] } });
            await expect(Message.send_to_permission('community_1', 'sender_id', 'Hello, onboarding!', 'onboarding')).rejects.toThrow('Community not found');
        });

        it('should send a message to groups with arbitrary permission', async () => {
            const mockSend = jest.spyOn(Message, 'send').mockResolvedValue({});
            const mockCommunity = {
                id: 'community_1',
                bot_phone: 'bot_phone',
                groups: [
                    { id: 'admin_group_1', group_id: 'admin_group_id_1' }
                ]
            };
            graphql.mockResolvedValue({ data: { communities: [mockCommunity] } });

            await Message.send_to_permission('community_1', 'sender_id', 'Hello, admins!', 'admin');

            expect(graphql).toHaveBeenCalledWith(expect.stringContaining('query SendToPermission'), { community_id: 'community_1', permission: ['admin'] });
            expect(mockSend).toHaveBeenCalledTimes(1);
            expect(mockSend).toHaveBeenNthCalledWith(1,
                'community_1',
                'sender_id',
                'group.admin_group_id_1',
                'bot_phone',
                'Hello, admins!',
                true, 
                'sender_id',
                `relay_to_admin_group`,
                0
            );

            mockSend.mockRestore();
        });

        it('should throw error when no groups found with specified permission', async () => {
            const mockCommunity = {
                id: 'community_1',
                bot_phone: 'bot_phone',
                groups: []
            };
            graphql.mockResolvedValue({ data: { communities: [mockCommunity] } });
            await expect(Message.send_to_permission('community_1', 'sender_id', 'Hello!', 'nonexistent')).rejects.toThrow('No groups found with permission: nonexistent');
        });

        it('should default to onboarding permission when not specified', async () => {
            const mockSend = jest.spyOn(Message, 'send').mockResolvedValue({});
            const mockCommunity = {
                id: 'community_1',
                bot_phone: 'bot_phone',
                groups: [
                    { id: 'onboarding_group_1', group_id: 'onboarding_group_id_1' }
                ]
            };
            graphql.mockResolvedValue({ data: { communities: [mockCommunity] } });

            await Message.send_to_permission('community_1', 'sender_id', 'Hello!');

            expect(graphql).toHaveBeenCalledWith(expect.stringContaining('query SendToPermission'), { community_id: 'community_1', permission: ['onboarding'] });
            mockSend.mockRestore();
        });
    });

    describe('send_permission_message', () => {
        let mockSend;

        beforeEach(() => {
            mockSend = jest.spyOn(Message, 'send').mockResolvedValue();
        });

        afterEach(() => {
            jest.clearAllMocks();
            if (mockSend) {
                mockSend.mockRestore();
            }
        });

        const mockMembership = {
            id: 'membership_123',
            user: {
                phone: '+1234567890'
            },
            community: {
                id: 'community_1',
                bot_phone: '+0987654321'
            }
        };

        it('should send announcement permission message', async () => {
            await Message.send_permission_message(mockMembership, 'announcement');

            expect(mockSend).toHaveBeenCalledWith(
                'community_1',
                'membership_123',
                '+1234567890',
                '+0987654321',
                'Congrats, you have been granted announcement permission! You can now use #announcement to send a message to everyone registered with Rhizal. The hashtag will trigger a script which will walk you through the process of drafting and sending an announcement.',
                false
            );
        });

        it('should send group_comms permission message', async () => {
            await Message.send_permission_message(mockMembership, 'group_comms');

            expect(mockSend).toHaveBeenCalledWith(
                'community_1',
                'membership_123',
                '+1234567890',
                '+0987654321',
                'Congrats, you have been granted group comms permissions! You can now communicate between groups where the Rhizal bot is present by using hashtags. For example, if there is a #leaders group, you can send messages to it from another group by typing #leaders.',
                false
            );
        });

        it('should send onboarding permission message', async () => {
            await Message.send_permission_message(mockMembership, 'onboarding');

            expect(mockSend).toHaveBeenCalledWith(
                'community_1',
                'membership_123',
                '+1234567890',
                '+0987654321',
                'Congrats, you have been granted onboarding permissions! You should see messages from new members appearing in a group that you\'ve been invited to. You can reply to these messages to respond to people who are joining or who message the Rhizal bot with a question.',
                false
            );
        });

        it('should not send message for unknown permission', async () => {
            await Message.send_permission_message(mockMembership, 'unknown_permission');

            expect(mockSend).not.toHaveBeenCalled();
        });

        it('should not send message for empty permission string', async () => {
            await Message.send_permission_message(mockMembership, '');

            expect(mockSend).not.toHaveBeenCalled();
        });

        it('should not send message for null permission', async () => {
            await Message.send_permission_message(mockMembership, null);

            expect(mockSend).not.toHaveBeenCalled();
        });

        it('should not send message for undefined permission', async () => {
            await Message.send_permission_message(mockMembership, undefined);

            expect(mockSend).not.toHaveBeenCalled();
        });

        it('should handle case-sensitive permission names', async () => {
            await Message.send_permission_message(mockMembership, 'Announcement');

            expect(mockSend).not.toHaveBeenCalled();
        });

        it('should use correct membership properties in send call', async () => {
            const customMembership = {
                id: 'membership_456',
                user: {
                    phone: '+9876543210'
                },
                community: {
                    id: 'community_2',
                    bot_phone: '+1111111111'
                }
            };

            await Message.send_permission_message(customMembership, 'announcement');

            expect(mockSend).toHaveBeenCalledWith(
                'community_2',
                'membership_456',
                '+9876543210',
                '+1111111111',
                expect.stringContaining('announcement permission'),
                false
            );
        });

        it('should handle multiple permission messages being sent sequentially', async () => {
            await Message.send_permission_message(mockMembership, 'announcement');
            await Message.send_permission_message(mockMembership, 'group_comms');
            await Message.send_permission_message(mockMembership, 'onboarding');

            expect(mockSend).toHaveBeenCalledTimes(3);
            expect(mockSend).toHaveBeenNthCalledWith(1,
                'community_1',
                'membership_123',
                '+1234567890',
                '+0987654321',
                expect.stringContaining('announcement permission'),
                false
            );
            expect(mockSend).toHaveBeenNthCalledWith(2,
                'community_1',
                'membership_123',
                '+1234567890',
                '+0987654321',
                expect.stringContaining('group comms permissions'),
                false
            );
            expect(mockSend).toHaveBeenNthCalledWith(3,
                'community_1',
                'membership_123',
                '+1234567890',
                '+0987654321',
                expect.stringContaining('onboarding permissions'),
                false
            );
        });

        it('should always pass false as log_message parameter', async () => {
            await Message.send_permission_message(mockMembership, 'announcement');

            expect(mockSend).toHaveBeenCalledWith(
                expect.any(String),
                expect.any(String),
                expect.any(String),
                expect.any(String),
                expect.any(String),
                false
            );
        });
    });
});